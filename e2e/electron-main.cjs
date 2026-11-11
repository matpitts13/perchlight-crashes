// A minimal Electron app (version 1.0.0, from package.json) for the end-to-end
// checks. E2E_MODE picks what it does:
//   crashpad-main      crashReporter.start({ submitURL }) and crash the main process
//   crashpad-renderer  the same, crashing a renderer instead
//   reports            print crashReporter.getUploadedReports() and quit
//   sentry-crash       @sentry/electron with a DSN, then crash the main process
//   sentry-send        start again so @sentry/electron sends the stored minidump
const { app, crashReporter, BrowserWindow } = require("electron");
const path = require("node:path");

const mode = process.env.E2E_MODE;
const userData = process.env.E2E_USER_DATA;
app.setPath("userData", userData);
app.setPath("crashDumps", path.join(userData, "Crashpad"));

let Sentry;
if (mode.startsWith("crashpad") || mode === "reports") {
  crashReporter.start({
    submitURL: process.env.SUBMIT_URL,
    uploadToServer: true,
    globalExtra: { install_id: "e2e-install-1", channel: "e2e" },
    extra: { main_only: "yes" },
  });
} else if (mode.startsWith("sentry")) {
  Sentry = require("@sentry/electron/main");
  Sentry.init({ dsn: process.env.SENTRY_DSN, release: "e2e-electron@3.0.0", environment: "e2e" });
}

const out = (o) => process.stdout.write(`E2E_RESULT ${JSON.stringify(o)}\n`);

app.whenReady().then(async () => {
  if (mode === "crashpad-main" || mode === "sentry-crash") {
    setTimeout(() => process.crash(), 1500);
    return;
  }
  if (mode === "crashpad-renderer") {
    const w = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: true, contextIsolation: false, sandbox: false } });
    await w.loadURL("about:blank");
    w.webContents.on("render-process-gone", (_e, details) => {
      out({ gone: details.reason });
      setTimeout(() => app.exit(0), 10000);
    });
    w.webContents.executeJavaScript("process.crash()").catch(() => {});
    return;
  }
  if (mode === "reports") {
    out({ reports: crashReporter.getUploadedReports().map((r) => ({ id: r.id, date: r.date })) });
    app.exit(0);
    return;
  }
  if (mode === "sentry-send") {
    setTimeout(async () => {
      await Sentry.flush(10000).catch(() => {});
      out({ flushed: true });
      app.exit(0);
    }, 8000);
  }
});
