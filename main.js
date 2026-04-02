
"use strict";
const http2 = require("http2");
const tls = require("tls");
const net = require("net");
const fs = require("fs");
const { WebSocket } = require("ws");
const { performance } = require("perf_hooks");

const CONFIG = {
    HOST: "discord.com",
    GUILD_ID: "",
    TOKEN: ["token1", 'token2'],
    EDGE_IPS: [
        "162.159.137.232",
        "162.159.136.232",
        "104.16.58.5"
    ],
    SESSION_POOL: 3,
    REQUESTS_PER_FIRE: 2,
};

let sessions = [];
let guilds = new Map();
let requestCache = new Map();
let tlsSession = null;
let mfaToken = "";


async function createSession(ip) {
    return new Promise((resolve) => {
        const start = performance.now();

        const socket = net.connect({ host: ip, port: 443 });
        socket.setNoDelay(true);

        const tlsSocket = tls.connect({
            socket,
            servername: CONFIG.HOST,
            ALPNProtocols: ["h2"],
            session: tlsSession,
            rejectUnauthorized: false
        });

        tlsSocket.once("session", s => tlsSession = s);

        const client = http2.connect(`https://${CONFIG.HOST}`, {
            createConnection: () => tlsSocket
        });

        client.once("connect", () => {
            resolve({
                client,
                ip,
                latency: performance.now() - start
            });
        });

        client.once("error", () => resolve(null));
        setTimeout(() => resolve(null), 1200);
    });
}

async function refreshSessions() {
    const results = await Promise.all(CONFIG.EDGE_IPS.map(createSession));
    
    sessions = results
        .filter(Boolean)
        .sort((a, b) => a.latency - b.latency)
        .slice(0, CONFIG.SESSION_POOL);

    sessions.forEach(s => {
        setInterval(() => {
            if (!s.client.destroyed) {
                try { s.client.ping(() => {}); } catch {}
            }
        }, 5000);
    });

    console.log(`[SESSION]: ${sessions.length}`);
}

function prepareRequest(vanity) {
    const body = JSON.stringify({ code: vanity });

    const headers = {
        ":method": "PATCH",
        ":path": `/api/v9/guilds/${CONFIG.GUILD_ID}/vanity-url`,
        ":authority": CONFIG.HOST,
        ":scheme": "https",
        "authorization": CONFIG.TOKEN,
        "content-type": "application/json",
        "content-length": Buffer.byteLength(body),
    };

    if (mfaToken) {
        headers["x-discord-mfa-authorization"] = mfaToken;
    }

    requestCache.set(vanity, { headers, body });
}

function fire(vanity, startTime) {
    const cached = requestCache.get(vanity);
    if (!cached) return;

    for (const { client, ip } of sessions) {
        if (client.destroyed) continue;

        for (let i = 0; i < CONFIG.REQUESTS_PER_FIRE; i++) {
            const req = client.request(cached.headers);

            req.on("response", (headers) => {
                const ms = (performance.now() - startTime).toFixed(2);
                console.log(`[${ip}] ${vanity} -> ${headers[":status"]} (${ms}ms)`);
            });

            req.end(cached.body);
        }
    }
}

function connectWS(token) {
    const ws = new WebSocket("wss://gateway.discord.gg/?v=9&encoding=json");

    ws.on("message", (msg) => {
        let data;
        try { data = JSON.parse(msg); } catch { return; }

        switch (data.t) {
            case "READY":
                data.d.guilds.forEach(g => {
                    if (g.vanity_url_code) {
                        guilds.set(g.id, g.vanity_url_code);
                        prepareRequest(g.vanity_url_code);
                    }
                });
                console.log("[WS]: ready");
                break;

            case "GUILD_UPDATE":
                const old = guilds.get(data.d.id);
                const now = data.d.vanity_url_code;

                if (old && old !== now) {
                    fire(old, performance.now());
                }

                guilds.set(data.d.id, now);
                break;
        }

        if (data.op === 10) {
            setInterval(() => {
                ws.send(JSON.stringify({ op: 1, d: null }));
            }, data.d.heartbeat_interval);
            
            ws.send(JSON.stringify({
                op: 2,
                d: {
                    token,
                    intents: 1,
                    properties: {
                        os: "linux",
                        browser: "chrome",
                        device: "pc"
                    }
                }
            }));
        }
    });

    ws.on("close", () => setTimeout(() => connectWS(token), 500));
}

async function main() {
    await refreshSessions();
    setInterval(refreshSessions, 30000);

    if (fs.existsSync("mfa.txt")) {
        setInterval(() => {
            const newToken = fs.readFileSync("mfa.txt", "utf8").trim();
            if (newToken && newToken !== mfaToken) {
                mfaToken = newToken;
                requestCache.clear();
                guilds.forEach(v => prepareRequest(v));
                console.log("[MFA]: updated");
            }
        }, 2000);
    }

    const tokens = [...CONFIG.TOKEN];

    tokens.forEach(connectWS);
}

main();
