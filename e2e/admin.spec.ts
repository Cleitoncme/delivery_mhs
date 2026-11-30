import { expect as baseExpect, test as base, type APIRequestContext } from "@playwright/test";
import { createHash, randomBytes, randomUUID, scryptSync } from "node:crypto";
import { Pool } from "pg";
const origin = `http://127.0.0.1:${Number(process.env.E2E_PORT ?? 3000)}`;
// New routes compile on first access in the local Next development server.
const expect = baseExpect.configure({ timeout: 30000 });
type Shop = { slug: string; tenantId: string; productId: string; email: string; password: string; userId: string; pool: Pool };
const test = base.extend<{ shop: Shop }>({
  shop: async ({}, provide) => {
    const pool = new Pool({ connectionString: process.env.DATABASE_URL });
    const slug = `test-${randomUUID()}`, tenantId = randomUUID(), categoryId = randomUUID(), productId = randomUUID(), userId = randomUUID();
    const email = `${randomUUID()}@example.test`, password = randomBytes(24).toString("hex"), salt = randomBytes(16).toString("hex");
    try {
      await pool.query("INSERT INTO tenants(id,slug,name,opening_hours_label) VALUES($1,$2,'Loja de teste','08:00 às 22:00')", [tenantId,slug]);
      await pool.query("INSERT INTO categories(id,tenant_id,slug,name) VALUES($1,$2,'teste','Teste')", [categoryId,tenantId]);
      await pool.query("INSERT INTO products(id,tenant_id,category_id,slug,subcategory,name,price_cents,unit) VALUES($1,$2,$3,'produto','Teste','Produto de teste',1000,'un')", [productId,tenantId,categoryId]);
      await pool.query("INSERT INTO admin_users(id,tenant_id,email,password_hash,role) VALUES($1,$2,$3,$4,'OPERATOR')", [userId,tenantId,email,`${salt}:${scryptSync(password,salt,64).toString("hex")}`]);
      await provide({ slug, tenantId, productId, email, password, userId, pool });
    } finally {
      // Remove exclusively the tenant UUID allocated by this test.
      for (const table of ["integration_events","order_access","order_cancellations","order_status_history","order_item_options","order_items","orders","addresses","customers"])
        await pool.query(`DELETE FROM ${table} WHERE tenant_id=$1`, [tenantId]);
      await pool.query("DELETE FROM admin_users WHERE id=$1", [userId]);
      for (const table of ["product_options","product_option_groups","products","categories"]) await pool.query(`DELETE FROM ${table} WHERE tenant_id=$1`, [tenantId]);
      await pool.query("DELETE FROM tenants WHERE id=$1", [tenantId]);
      await pool.end();
    }
  },
});
test.describe.configure({ timeout: 90000 });
async function login(request: APIRequestContext, shop: Shop) {
  expect((await request.post("/api/admin/session", { headers: { Origin: origin }, data: { slug: shop.slug, email: shop.email, password: shop.password } })).status()).toBe(200);
}
async function submitOrder(request: APIRequestContext, shop: Shop, fulfillment: string, optionIds: string[], quantity: number) {
  const response = await request.post(`/api/v1/lojas/${shop.slug}/pedidos`, {
    headers: { "Idempotency-Key": randomUUID() },
    data: { customer: { name: "Cliente Teste", phone: "49999999999" }, fulfillment, payment: "PIX", items: [{ productId: shop.productId, quantity, optionIds }],
      ...(fulfillment === "DELIVERY" ? { address: { street: "Rua Teste", number: "1", neighborhood: "Centro", city: "Chapecó", state: "SC", zipCode: "89801000" } } : {}) },
  });
  return response;
}
async function order(request: APIRequestContext, shop: Shop, fulfillment = "PICKUP") {
  const response = await submitOrder(request, shop, fulfillment, [], 1);
  expect(response.status()).toBe(201);
  return await response.json() as { id: string; number: string };
}
test("estoque de complementos e devolução concorrente somente em Novo", async ({ request, shop }) => {
  const group = randomUUID();
  const option = randomUUID();
  await shop.pool.query("UPDATE products SET stock_quantity=4 WHERE id=$1", [shop.productId]);
  await shop.pool.query("INSERT INTO product_option_groups(id,tenant_id,product_id,name,max_selections) VALUES($1,$2,$3,'Grupo',1)", [group, shop.tenantId, shop.productId]);
  await shop.pool.query("INSERT INTO product_options(id,tenant_id,option_group_id,name,stock_quantity) VALUES($1,$2,$3,'Extra',2)", [option, shop.tenantId, group]);
  const submit = () => submitOrder(request, shop, "PICKUP", [option], 2);
  const stock = async () => (await shop.pool.query(
    "SELECT p.stock_quantity AS product, o.stock_quantity AS option FROM products p CROSS JOIN product_options o WHERE p.id=$1 AND o.id=$2",
    [shop.productId, option],
  )).rows[0];
  const orders = await Promise.all([submit(), submit()]);
  expect(orders.map((response) => response.status()).sort()).toEqual([201, 409]);
  const { id } = await orders.find((response) => response.ok())!.json();
  expect(await stock()).toEqual({ product: 2, option: 0 });
  await login(request, shop);
  const cancel = (id: string, expectedStatus: string) => request.post(
    `/api/admin/pedidos/${id}/cancelamento`,
    { headers: { Origin: origin }, data: { expectedStatus, reason: "OTHER" } },
  );
  const cancellations = await Promise.all([cancel(id, "NEW"), cancel(id, "NEW")]);
  expect(cancellations.map((response) => response.status()).sort()).toEqual([200, 409]);
  expect(await stock()).toEqual({ product: 4, option: 2 });
  const movements = await shop.pool.query("SELECT quantity_delta FROM inventory_movements WHERE order_id=$1 ORDER BY quantity_delta", [id]);
  expect(movements.rows.map((row) => row.quantity_delta)).toEqual([-2, -2, 2, 2]);

  const next = await submit();
  expect(next.status()).toBe(201);
  const nextOrder = await next.json();
  expect((await request.patch(`/api/admin/pedidos/${nextOrder.id}/status`, {
    headers: { Origin: origin }, data: { expectedStatus: "NEW", status: "PREPARING" },
  })).status()).toBe(200);
  expect((await cancel(nextOrder.id, "PREPARING")).status()).toBe(200);
  expect(await stock()).toEqual({ product: 2, option: 0 });
});
test("visitante preserva cadastro e dados históricos ao repetir telefone", async ({ request, shop }) => {
  const first = await order(request, shop, "DELIVERY");
  const second = await request.post(`/api/v1/lojas/${shop.slug}/pedidos`, {
    headers: { "Idempotency-Key": randomUUID() },
    data: {
      customer: { name: "Outro nome", phone: "+55 (49) 99999-9999", email: "outro@example.test" },
      fulfillment: "PICKUP", payment: "PIX",
      items: [{ productId: shop.productId, quantity: 1 }],
    },
  });
  expect(second.status()).toBe(201);
  const { id: secondId } = await second.json();
  const customers = await shop.pool.query("SELECT name,phone,email FROM customers WHERE tenant_id=$1", [shop.tenantId]);
  expect(customers.rows).toEqual([{ name: "Cliente Teste", phone: "49999999999", email: null }]);
  await login(request, shop);
  const response = await request.get("/api/admin/pedidos");
  expect(response.status()).toBe(200);
  const { orders } = await response.json();
  expect(orders).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: first.id, customer: expect.objectContaining({ name: "Cliente Teste" }), address: expect.objectContaining({ street: "Rua Teste" }) }),
    expect.objectContaining({ id: secondId, customer: expect.objectContaining({ name: "Outro nome", phone: "49999999999" }), address: null }),
  ]));
});

test("painel autentica e cliente acompanha status real após recarregar", async ({ page, browser, shop }) => {
  test.setTimeout(150000);
  const customer = await browser.newContext({ baseURL: origin });
  try {
    const created = await order(customer.request, shop);
    expect((await customer.request.get(`/api/v1/lojas/${shop.slug}/pedidos/${created.id}`)).status()).toBe(200);
    const tracking = await customer.newPage();
    await tracking.goto(`/loja/${shop.slug}/pedido/${created.id}`);
    await expect(tracking.getByRole("heading", { name: `Pedido #${created.number}` })).toBeVisible();
    await page.goto("/admin/pedidos");
    await expect(page).toHaveURL(/\/admin\/login$/);
    await page.getByLabel("Loja", { exact: true }).fill(shop.slug);
    await page.getByLabel("E-mail", { exact: true }).fill(shop.email);
    await page.getByLabel("Senha", { exact: true }).fill(shop.password);
    await page.getByRole("button", { name: "Entrar", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "Visão geral", exact: true }),
    ).toBeVisible();
    await page.getByRole("link", { name: "Pedidos", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Pedidos", exact: true })).toBeVisible();
    await expect(page.getByLabel("Filtrar pedidos por período")).toHaveValue("TODAY");
    await expect(page.getByLabel("Filtrar pedidos por status")).toHaveValue("ALL");
    await expect(
      page.getByRole("navigation", { name: "Páginas de pedidos" }),
    ).toHaveCount(0);
    await expect(page.locator(".admin-sidebar a", { hasText: "Complementos" })).toHaveCount(1);
    await expect(page.locator("nav.catalog-actions")).toHaveCount(0);
    const columnLayout = await page.locator(".kanban-column").first().evaluate((column) => ({
      overflowY: getComputedStyle(column).overflowY,
      headingPosition: getComputedStyle(column.querySelector("h2")!).position,
    }));
    expect(columnLayout).toEqual({ overflowY: "auto", headingPosition: "sticky" });
    if ((page.viewportSize()?.width ?? 0) >= 1200) {
      const kanbanFits = await page.locator(".kanban").evaluate(
        (kanban) => kanban.scrollWidth <= kanban.clientWidth + 1,
      );
      expect(kanbanFits).toBe(true);
    }
    await page.getByRole("button", { name: new RegExp(`#${created.number}`) }).click();
    await page.getByRole("button", { name: "Aceitar pedido" }).click();
    await expect(tracking.getByRole("status")).toContainText("Em separação", { timeout: 20000 });
    await tracking.reload();
    await expect(tracking.getByRole("status")).toContainText("Em separação");
    const history = await shop.pool.query("SELECT actor_id FROM order_status_history WHERE order_id=$1 AND status='PREPARING'", [created.id]);
    expect(history.rows).toEqual([{ actor_id: shop.userId }]);
    await page.getByRole("button", { name: "Sair", exact: true }).click();
    await expect(page).toHaveURL(/\/admin\/login$/);
    expect((await page.request.get("/api/admin/pedidos")).status()).toBe(401);
  } finally { await customer.close(); }
});
test("dashboard calcula métricas da loja e protege os filtros", async ({ page, shop }) => {
  const completed = await order(page.request, shop);
  await login(page.request, shop);
  const change = (expectedStatus: string, status: string) =>
    page.request.patch(`/api/admin/pedidos/${completed.id}/status`, {
      headers: { Origin: origin },
      data: { expectedStatus, status },
    });
  for (const [from, to] of [
    ["NEW", "PREPARING"],
    ["PREPARING", "READY"],
    ["READY", "COMPLETED"],
  ])
    expect((await change(from, to)).status()).toBe(200);
  await order(page.request, shop);
  const response = await page.request.get("/api/admin/dashboard");
  expect(response.status()).toBe(200);
  const dashboard = await response.json();
  expect(dashboard.summary).toMatchObject({
    revenue: 1000,
    completedOrders: 1,
    averageTicket: 1000,
    totalOrders: 2,
  });
  expect(dashboard.statusCounts.NEW).toBe(1);
  expect(dashboard.statusCounts.COMPLETED).toBe(1);
  expect((await page.request.get("/api/admin/dashboard?days=30")).status()).toBe(400);
  await page.goto("/admin");
  await expect(page.getByRole("heading", { name: "Visão geral" })).toBeVisible();
  await expect(page.getByText("R$ 10,00", { exact: true }).first()).toBeVisible();
  await expect(page.getByText("1 pedidos ativos", { exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Abrir painel de pedidos →" })).toBeVisible();
});
test("clientes exibe contatos, métricas e histórico somente da loja", async ({ page, shop }) => {
  const completed = await order(page.request, shop);
  await order(page.request, shop, "DELIVERY");
  await login(page.request, shop);
  const change = (expectedStatus: string, status: string) =>
    page.request.patch(`/api/admin/pedidos/${completed.id}/status`, {
      headers: { Origin: origin },
      data: { expectedStatus, status },
    });
  for (const [from, to] of [["NEW", "PREPARING"], ["PREPARING", "READY"], ["READY", "COMPLETED"]])
    expect((await change(from, to)).status()).toBe(200);

  const listResponse = await page.request.get("/api/admin/clientes?q=Cliente%20Teste");
  expect(listResponse.status()).toBe(200);
  const list = await listResponse.json();
  expect(list.customers).toHaveLength(1);
  expect(list.customers[0]).toMatchObject({
    name: "Cliente Teste",
    phone: "49999999999",
    orderCount: 2,
    completedOrders: 1,
    totalSpent: 1000,
  });
  const customerId = list.customers[0].id as string;
  const detail = await (await page.request.get(`/api/admin/clientes/${customerId}`)).json();
  expect(detail.orders).toHaveLength(2);
  expect(detail.addresses).toHaveLength(1);
  expect(detail.summary).toMatchObject({ orderCount: 2, completedOrders: 1, totalSpent: 1000, averageTicket: 1000 });
  expect((await page.request.get("/api/admin/clientes/00000000-0000-4000-8000-000000000000")).status()).toBe(404);

  await page.goto("/admin/clientes");
  await expect(page.getByRole("heading", { name: "Clientes", exact: true })).toBeVisible();
  await page.getByPlaceholder("Buscar por nome, telefone ou e-mail").fill("49999999999");
  await page.getByRole("button", { name: /Cliente Teste/ }).click();
  await expect(page.getByRole("heading", { name: "Cliente Teste" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Histórico de pedidos" })).toBeVisible();
  await expect(page.locator(".customer-detail").getByText("R$ 10,00", { exact: true }).first()).toBeVisible();
});
test("kanban bloqueia novos e avança apenas para a próxima etapa", async ({ page, shop }, testInfo) => {
  const created = await order(page.request, shop);
  await login(page.request, shop);
  await page.goto("/admin/pedidos");
  const card = page.getByRole("button", { name: new RegExp(`#${created.number}`) });
  await expect(card).toHaveAttribute("draggable", "false");
  await card.click();
  await page.getByRole("button", { name: "Aceitar pedido" }).click();
  const preparing = page.locator('[data-status="PREPARING"]');
  const ready = page.locator('[data-status="READY"]');
  const preparingCard = preparing.getByRole("button", {
    name: new RegExp(`#${created.number}`),
  });
  await expect(preparingCard).toHaveAttribute("draggable", "true");
  if (testInfo.project.name === "mobile") {
    await preparingCard.click();
    await page.getByRole("button", { name: "Marcar como pronto" }).click();
  } else {
    await preparingCard.dragTo(ready);
  }
  await expect.poll(async () => {
    const saved = await shop.pool.query(
      "SELECT status FROM orders WHERE id=$1",
      [created.id],
    );
    return saved.rows[0]?.status;
  }).toBe("READY");
  await expect(
    ready.getByRole("button", { name: new RegExp(`#${created.number}`) }),
  ).toBeVisible();
});
test("operador cancela pedido com auditoria e cliente vê apenas o motivo público", async ({ page, shop }) => {
  const created = await order(page.request, shop);
  await login(page.request, shop);
  await page.goto("/admin/pedidos");
  await page.getByRole("button", { name: new RegExp(`#${created.number}`) }).click();
  await page.getByRole("button", { name: "Cancelar pedido" }).click();
  await page.getByLabel("Motivo do cancelamento").selectOption("CUSTOMER_REQUEST");
  await page.getByLabel("Observação interna do cancelamento").fill("Solicitação confirmada por telefone.");
  await page.getByRole("button", { name: "Confirmar cancelamento" }).click();

  await expect.poll(async () => (await shop.pool.query("SELECT status FROM orders WHERE id=$1", [created.id])).rows[0]?.status).toBe("CANCELED");
  const audit = await shop.pool.query(
    "SELECT previous_status,reason,internal_note,actor_id FROM order_cancellations WHERE order_id=$1",
    [created.id],
  );
  expect(audit.rows).toEqual([{
    previous_status: "NEW",
    reason: "CUSTOMER_REQUEST",
    internal_note: "Solicitação confirmada por telefone.",
    actor_id: shop.userId,
  }]);
  expect((await shop.pool.query("SELECT status,actor_id FROM order_status_history WHERE order_id=$1 ORDER BY created_at DESC LIMIT 1", [created.id])).rows[0]).toEqual({ status: "CANCELED", actor_id: shop.userId });
  expect((await shop.pool.query("SELECT event_type FROM integration_events WHERE aggregate_id=$1 AND event_type='ORDER_CANCELED'", [created.id])).rows).toEqual([{ event_type: "ORDER_CANCELED" }]);

  const tracking = await page.request.get(`/api/v1/lojas/${shop.slug}/pedidos/${created.id}`);
  expect(tracking.status()).toBe(200);
  const publicOrder = await tracking.json();
  expect(publicOrder.cancellation).toEqual({ reason: "CUSTOMER_REQUEST", at: expect.any(String) });
  expect(JSON.stringify(publicOrder)).not.toContain("Solicitação confirmada");
  const repeated = await page.request.post(`/api/admin/pedidos/${created.id}/cancelamento`, {
    headers: { Origin: origin },
    data: { expectedStatus: "NEW", reason: "OTHER" },
  });
  expect(repeated.status()).toBe(409);
});
test("API bloqueia anônimo, origem externa, consulta e sessão expirada", async ({ request, shop }) => {
  expect((await request.get("/api/admin/pedidos")).status()).toBe(401);
  expect((await request.get("/api/admin/dashboard")).status()).toBe(401);
  expect((await request.get("/api/admin/clientes")).status()).toBe(401);
  const created = await order(request, shop);
  await login(request, shop);
  const path = `/api/admin/pedidos/${created.id}/status`, data = { expectedStatus: "NEW", status: "PREPARING" };
  const cancellationPath = `/api/admin/pedidos/${created.id}/cancelamento`;
  expect((await request.patch(path, { data, headers: { Origin: "https://externo.example" } })).status()).toBe(403);
  expect((await request.patch(path, { data })).status()).toBe(403);
  await shop.pool.query("UPDATE admin_users SET role='VIEWER' WHERE id=$1", [shop.userId]);
  expect((await request.get("/api/admin/pedidos")).status()).toBe(200);
  expect((await request.patch(path, { data, headers: { Origin: origin } })).status()).toBe(403);
  expect((await request.post(cancellationPath, { data: { expectedStatus: "NEW", reason: "OTHER" }, headers: { Origin: origin } })).status()).toBe(403);
  await shop.pool.query("UPDATE admin_sessions SET expires_at=now()-interval '1 second' WHERE user_id=$1", [shop.userId]);
  expect((await request.get("/api/admin/pedidos")).status()).toBe(401);
});
test("filtro preserva pendentes antigos e limita concluídos pela data", async ({ request, shop }) => {
  const created = await order(request, shop);
  await login(request, shop);
  await shop.pool.query(
    "UPDATE orders SET created_at=now()-interval '10 days' WHERE id=$1",
    [created.id],
  );
  const today = await request.get("/api/admin/pedidos");
  expect(today.status()).toBe(200);
  expect((await today.json()).orders.map((item: { id: string }) => item.id)).toContain(created.id);
  const change = (expectedStatus: string, status: string) =>
    request.patch(`/api/admin/pedidos/${created.id}/status`, {
      headers: { Origin: origin },
      data: { expectedStatus, status },
    });
  for (const [from, to] of [["NEW", "PREPARING"], ["PREPARING", "READY"], ["READY", "COMPLETED"]])
    expect((await change(from, to)).status()).toBe(200);
  const currentDay = await (await request.get("/api/admin/pedidos")).json();
  expect(currentDay.orders.map((item: { id: string }) => item.id)).not.toContain(created.id);
  const oldDate = (
    await shop.pool.query<{ date: string }>(
      "SELECT to_char((created_at AT TIME ZONE 'America/Sao_Paulo')::date,'YYYY-MM-DD') date FROM orders WHERE id=$1",
      [created.id],
    )
  ).rows[0].date;
  const historical = await (
    await request.get(`/api/admin/pedidos?date=${oldDate}&status=COMPLETED`)
  ).json();
  expect(historical.orders.map((item: { id: string }) => item.id)).toContain(created.id);
  expect((await request.get("/api/admin/pedidos?status=INVALID")).status()).toBe(400);
});
test("acompanhamento exige cookie e administrador só acessa sua loja", async ({ request, playwright, shop }) => {
  const created = await order(request, shop), path = `/api/v1/lojas/${shop.slug}/pedidos/${created.id}`;
  const stranger = await playwright.request.newContext({ baseURL: origin });
  try {
    expect((await stranger.get(path)).status()).toBe(404);
    const own = await request.get(path);
    expect(own.status()).toBe(200);
    expect(await own.json()).not.toHaveProperty("customer");
    expect((await request.get(`/api/v1/lojas/mhs-mercado/pedidos/${created.id}`)).status()).toBe(404);
    await login(request, shop);
    const ownCustomers = await (await request.get("/api/admin/clientes")).json();
    const ownCustomerId = ownCustomers.customers[0].id as string;
    const otherId = (await shop.pool.query("SELECT id FROM tenants WHERE slug='mhs-mercado'")).rows[0].id;
    await shop.pool.query("UPDATE admin_users SET tenant_id=$1 WHERE id=$2", [otherId, shop.userId]);
    const list = await (await request.get("/api/admin/pedidos")).json();
    expect(list.orders.every((item: { tenantId: string }) => item.tenantId === otherId)).toBe(true);
    expect((await request.get(`/api/admin/clientes/${ownCustomerId}`)).status()).toBe(404);
    expect((await request.patch(`/api/admin/pedidos/${created.id}/status`, { headers: { Origin: origin }, data: { expectedStatus: "NEW", status: "PREPARING" } })).status()).toBe(404);
  } finally { await stranger.dispose(); }
});
test("concorrência registra uma transição e retirada não sai para entrega", async ({ request, shop }) => {
  const created = await order(request, shop);
  await login(request, shop);
  const change = (expectedStatus: string, status: string) => request.patch(`/api/admin/pedidos/${created.id}/status`, { headers: { Origin: origin }, data: { expectedStatus, status } });
  expect((await change("NEW","COMPLETED")).status()).toBe(409);
  const concurrent = await Promise.all([change("NEW","PREPARING"),change("NEW","PREPARING")]);
  expect(concurrent.map(r => r.status()).sort()).toEqual([200,409]);
  expect((await change("PREPARING","READY")).status()).toBe(200);
  expect((await change("READY","OUT_FOR_DELIVERY")).status()).toBe(409);
  expect((await change("READY","COMPLETED")).status()).toBe(200);
  expect((await change("COMPLETED","NEW")).status()).toBe(409);
  const history = await shop.pool.query("SELECT status FROM order_status_history WHERE order_id=$1 ORDER BY created_at", [created.id]);
  expect(history.rows.map(r => r.status)).toEqual(["NEW","PREPARING","READY","COMPLETED"]);
  expect((await shop.pool.query("SELECT id FROM integration_events WHERE aggregate_id=$1 AND event_type='ORDER_STATUS_CHANGED'", [created.id])).rowCount).toBe(3);
});
test("entrega percorre todos os estados e usuário desativado perde acesso", async ({ request, shop }) => {
  const created = await order(request, shop, "DELIVERY");
  await login(request, shop);
  const states = ["NEW","PREPARING","READY","OUT_FOR_DELIVERY","COMPLETED"];
  for (let i=1; i<states.length; i++) {
    expect((await request.patch(`/api/admin/pedidos/${created.id}/status`, { headers: { Origin: origin }, data: { expectedStatus: states[i-1], status: states[i] } })).status()).toBe(200);
  }
  await shop.pool.query("UPDATE admin_users SET active=false WHERE id=$1", [shop.userId]);
  expect((await request.get("/api/admin/pedidos")).status()).toBe(401);
});
test("login limita tentativas sem emitir sessão", async ({ request, shop }) => {
  for (let i=0; i<11; i++) {
    const spoofedAddress = `203.0.113.${i + 1}`;
    const response = await request.post("/api/admin/session", { headers: { Origin: origin, "X-Forwarded-For": spoofedAddress }, data: { slug: shop.slug, email: shop.email, password: "incorreta" } });
    expect(response.status()).toBe(i === 10 ? 429 : 401);
    expect(response.headers()["set-cookie"]).toBeUndefined();
    if (i === 10) expect(Number(response.headers()["retry-after"])).toBeGreaterThan(0);
  }
  const spoofedHashes = Array.from({ length: 11 }, (_, index) =>
    createHash("sha256")
      .update(`address:203.0.113.${index + 1}`)
      .digest("hex"),
  );
  const trustedAddressLimits = await shop.pool.query(
    "SELECT count(*)::int total FROM admin_login_limits WHERE key_hash::text=ANY($1::text[])",
    [spoofedHashes],
  );
  expect(trustedAddressLimits.rows[0].total).toBe(0);
});

test("login válido gira a sessão sem consumir o limite da conta", async ({ request, shop }) => {
  for (let i = 0; i < 11; i++) {
    const response = await request.post("/api/admin/session", {
      headers: { Origin: origin },
      data: { slug: shop.slug, email: shop.email, password: shop.password },
    });
    expect(response.status()).toBe(200);
    const cookie = response.headers()["set-cookie"] ?? "";
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toMatch(/SameSite=Strict/i);
    expect(cookie).toContain("Path=/");
  }
  const sessions = await shop.pool.query(
    "SELECT count(*)::int total FROM admin_sessions WHERE user_id=$1",
    [shop.userId],
  );
  expect(sessions.rows[0].total).toBe(1);
});
