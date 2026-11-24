const [action, requestId, option] = process.argv.slice(2);
const adminBase = `http://127.0.0.1:${process.env.AGENDA_PORT ?? "4550"}/v1/admin/pair`;

async function admin(path: string, body?: Record<string, string>) {
  const response = await fetch(adminBase + path, {
    method: body ? "POST" : "GET",
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
    redirect: "error",
    signal: AbortSignal.timeout(5000),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? `HTTP ${response.status}`);
  return data;
}

try {
  if (action === "start") {
    const session = await admin("/start", {});
    console.log(session.uri);
  } else if (action === "pending") {
    const { pending } = await admin("/pending");
    console.table(pending.map(({ requestId, device, formattedCode, expiresAt }: Record<string, string>) => ({
      requestId, device, code: formattedCode, expiresAt,
    })));
  } else if (action === "approve" && requestId && (option === "owner" || option === "friend")) {
    const result = await admin("/approve", { requestId, role: option });
    console.log(JSON.stringify(result));
  } else if (action === "deny" && requestId) {
    await admin("/deny", { requestId });
    console.log("Pedido recusado.");
  } else {
    console.error("Uso: manage-pairing.js start | pending | approve <request-id> owner|friend | deny <request-id>");
    process.exitCode = 1;
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : "Falha ao consultar o hub local.");
  process.exitCode = 1;
}

export {};
