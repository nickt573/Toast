// Dev server only: lets `npm run look` read and drive every running copy of Toast through vite's own socket
import { networkInterfaces } from "node:os";

const CLIENT = "/devtools/bridge/client.js";

// Commands are only taken from this machine, never from other devices on the network
function fromThisMachine(req) {
  const addr = (req.socket.remoteAddress || "").replace(/^::ffff:/, "");
  if (addr === "127.0.0.1" || addr === "::1") return true;
  return Object.values(networkInterfaces()).flat().some((i) => i && i.address === addr);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => { try { resolve(body ? JSON.parse(body) : {}); } catch (e) { reject(e); } });
    req.on("error", reject);
  });
}

export default function toastBridge() {
  const clients = new Map();
  const pending = new Map();
  let seq = 0;

  return {
    name: "toast-dev-bridge",
    apply: "serve",

    transformIndexHtml() {
      return [{ tag: "script", attrs: { type: "module", src: CLIENT }, injectTo: "head" }];
    },

    configureServer(server) {
      server.ws.on("toast-look:hello", (info, client) => {
        if (!clients.has(info.id)) client.socket?.once?.("close", () => clients.delete(info.id));
        clients.set(info.id, { ...info, client, seen: Date.now() });
      });
      server.ws.on("toast-look:result", ({ seq: n, ok, value, error }) => {
        const p = pending.get(n);
        if (!p) return;
        pending.delete(n);
        clearTimeout(p.timer);
        p.resolve(ok ? { ok, value } : { ok, error });
      });

      const ask = (c, op, args, ms) => {
        const n = ++seq;
        return new Promise((resolve) => {
          const timer = setTimeout(() => { pending.delete(n); resolve({ ok: false, error: "timed out" }); }, ms);
          pending.set(n, { resolve, timer });
          c.client.send("toast-look:run", { seq: n, op, args: args || {} });
        });
      };

      // A closed page leaves at once; a hidden window answers slowly, so it stays while its hellos keep coming
      const live = async () => {
        await Promise.all([...clients.values()].map(async (c) => {
          if ((await ask(c, "ping", {}, 2000)).ok) c.seen = Date.now();
          else if (Date.now() - c.seen > 60000) clients.delete(c.id);
        }));
        return [...clients.values()].filter((c) => Date.now() - c.seen < 15000);
      };

      server.middlewares.use("/__look", async (req, res) => {
        const send = (code, data) => {
          res.statusCode = code;
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify(data));
        };
        if (!fromThisMachine(req)) return send(403, { error: "only this machine may drive the app" });

        if (req.url === "/clients") {
          return send(200, (await live()).map((c) => ({ id: c.id, platform: c.platform, ua: c.ua, w: c.w, h: c.h, started: c.started })));
        }
        if (req.url === "/run" && req.method === "POST") {
          let body;
          try { body = await readBody(req); } catch { return send(400, { error: "bad json" }); }
          const target = (await live()).filter((c) => !body.id || c.id === body.id).sort((a, b) => b.seen - a.seen)[0];
          if (!target) return send(404, { error: "no app connected" });
          const result = await ask(target, body.op, body.args, body.timeout || 20000);
          return send(200, result);
        }
        send(404, { error: "unknown route" });
      });
    },
  };
}
