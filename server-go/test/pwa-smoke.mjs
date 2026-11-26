import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

test("PWA opens Go Hub, persists a contact and downloads the native Apple profile", { timeout: 30_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "almanaque-pwa-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "agenda");
  execFileSync("go", ["build", "-o", bin, "./cmd/agenda"], {
    cwd: fileURLToPath(new URL("../", import.meta.url)),
    stdio: "inherit",
  });
  const child = spawn(bin, [], {
    env: {
      ...process.env,
      AGENDA_DATA_DIR: dir,
      AGENDA_PORT: "0",
      DEMO_MODE: "1",
      AGENDA_WEB_DIST_DIR: fileURLToPath(new URL("../../web/dist/", import.meta.url)),
    },
  });
  const exited = once(child, "exit");
  let browser;
  try {
    const [line] = await Promise.race([
      once(child.stderr, "data"),
      exited.then(([code]) => { throw new Error(`Almanaque failed to start: ${code}`); }),
    ]);
    const origin = String(line).match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
    assert.ok(origin, String(line));
    browser = await chromium.launch(process.env.PLAYWRIGHT_CHANNEL ? {channel: process.env.PLAYWRIGHT_CHANNEL} : {});
    const page = await browser.newPage({ acceptDownloads: true });
    page.setDefaultTimeout(6000);
    const pageErrors = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));
    await page.goto(origin);
    await page.getByRole("button", { name: "Usar Servidor Local" }).click();
    await page.getByRole("button", { name: "Contatos", exact: true }).click();
    await page.getByRole("button", { name: "Ana Clara Souza" }).waitFor();
    await page.getByRole("button", { name: "Novo Contato" }).click();
    await page.locator(".modal").getByRole("textbox").first().fill("Contato PWA de teste");
    await page.getByRole("button", { name: "Salvar Contato" }).click();
    await page.getByRole("button", { name: "Contato PWA de teste" }).waitFor();
    await page.reload();
    await page.getByRole("button", { name: "Contatos", exact: true }).click();
    await page.getByRole("button", { name: "Contato PWA de teste" }).waitFor();
    await page.getByRole("button", { name: "CalDAV / Dispositivos" }).click();
    const downloadPromise = page.waitForEvent("download");
    await page.getByRole("button", { name: "Baixar Perfil .mobileconfig" }).click();
    const profile = await downloadPromise;
    assert.equal(profile.suggestedFilename(), "agenda-owner.mobileconfig");
    const data = readFileSync(await profile.path(), "utf8");
    assert.match(data, /com\.apple\.caldav\.account/);
    assert.match(data, /com\.apple\.carddav\.account/);
    assert.deepEqual(pageErrors, []);
  } finally {
    await browser?.close();
    child.kill("SIGTERM");
    await exited;
  }
});
