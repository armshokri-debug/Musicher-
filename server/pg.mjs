// Minimal PostgreSQL wire-protocol client. Zero dependencies: the backend
// talks to PostgreSQL (and Supabase-compatible servers) with node:net and
// node:crypto only, so the product's dependency set stays unchanged and no
// lockfile churn is needed.
//
// Supported: startup with cleartext, MD5 and SCRAM-SHA-256 authentication
// (the PostgreSQL 14+ default), optional TLS upgrade (SSLRequest) for
// sslmode=require / Supabase connections, the simple query protocol with
// escaped literals, and transactions. Passwords travel only under SCRAM;
// the server signature is verified. SASLprep is not applied — use simple
// passwords or connect over TLS.
//
// The client serializes queries on one connection (node is single-threaded
// and every caller awaits), which is all the backend needs; a pool would be
// a drop-in later.
import {createHash, createHmac, pbkdf2Sync, randomBytes} from "node:crypto";
import {connect as tcpConnect} from "node:net";
import {connect as tlsConnect} from "node:tls";

const PROTOCOL_VERSION = 196608; // 3.0
const SSL_REQUEST_CODE = 80877103;

function parseUrl(url) {
  const parsed = new URL(url);
  if (parsed.protocol !== "postgresql:" && parsed.protocol !== "postgres:") {
    throw new Error("pg: unsupported connection scheme " + parsed.protocol);
  }
  const params = new URLSearchParams(parsed.search);
  const sslmode = params.get("sslmode") || params.get("ssl") || "require";
  return {
    host: parsed.hostname || "127.0.0.1",
    port: Number(parsed.port) || 5432,
    user: decodeURIComponent(parsed.username || "postgres"),
    password: decodeURIComponent(parsed.password || ""),
    database: decodeURIComponent(parsed.pathname.replace(/^\//, "")),
    ssl: sslmode === "require" || sslmode === "verify-full" ? true : sslmode === "disable" ? false : "strict"
  };
}

const int32 = (value) => {
  const buffer = Buffer.alloc(4);
  buffer.writeInt32BE(value, 0);
  return buffer;
};
const frame = (type, payload) => Buffer.concat([Buffer.from([type]), int32(4 + payload.length), payload]);
const cstring = (text) => Buffer.concat([Buffer.from(text, "utf8"), Buffer.from([0])]);
const asText = (bytes) => bytes.toString("utf8");

class Reader {
  constructor(socket) {
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.waiters = [];
    this.buffered = [];
    this.closed = null;
    socket.on("data", (chunk) => {
      this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
      this.flush();
    });
    const fail = (err) => {
      this.closed = err;
      while (this.waiters.length > 0) {
        const waiter = this.waiters.shift();
        waiter(null, err);
      }
    };
    socket.on("error", (err) => fail(err));
    socket.on("close", () => fail(new Error("pg: connection closed")));
  }
  flush() {
    // Message framing: Byte1 type + Int32 length (including itself).
    while (this.buffer.length >= 5) {
      const length = this.buffer.readInt32BE(1);
      if (this.buffer.length < 1 + length) break;
      const type = String.fromCharCode(this.buffer[0]);
      const payload = this.buffer.subarray(5, 1 + length);
      this.buffer = this.buffer.subarray(1 + length);
      const waiter = this.waiters.shift();
      if (waiter) waiter(type, payload);
      else this.buffered.push({type, payload});
    }
  }
  next() {
    if (this.closed) return Promise.reject(this.closed);
    if (this.buffered.length > 0) return Promise.resolve(this.buffered.shift());
    return new Promise((resolve) => {
      this.waiters.push((type, payload) => {
        if (type === null) this.closed = payload;
        resolve({type, payload});
      });
      this.flush();
    });
  }
}

async function openSocket(host, port, ssl) {
  const socket = tcpConnect({host, port});
  await new Promise((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  socket.setNoDelay(true);
  if (ssl === false) return socket;
  // SSLRequest: Int32 length (8) + Int32 code. 'S' → upgrade, 'N' → refused.
  // There is no silent downgrade: a server that refuses TLS fails the
  // connection unless the caller explicitly chose sslmode=disable.
  socket.write(Buffer.concat([int32(8), int32(SSL_REQUEST_CODE)]));
  const answer = await new Promise((resolve, reject) => {
    socket.once("data", (chunk) => resolve(chunk[0]));
    socket.once("error", reject);
    socket.once("close", () => reject(new Error("pg: connection closed")));
  });
  if (answer !== 0x53) {
    throw new Error("pg: the server refused TLS (SSLRequest answered 'N') — no plaintext downgrade; use sslmode=disable only for disposable environments");
  }
  const tls = tlsConnect({socket, servername: host, rejectUnauthorized: true});
  await new Promise((resolve, reject) => {
    tls.once("secureConnect", resolve);
    tls.once("error", reject);
  });
  return tls;
}

function scramProof(password, serverFirst, clientFirstBare, nonce) {
  const parts = Object.fromEntries(serverFirst.split(",").map((part) => [part.slice(0, part.indexOf("=")), part.slice(part.indexOf("=") + 1)]));
  if (!parts.r.startsWith(nonce)) throw new Error("pg: SCRAM nonce mismatch");
  const salt = Buffer.from(parts.s, "base64");
  const iterations = Number(parts.i);
  const saltedPassword = pbkdf2Sync(Buffer.from(password, "utf8"), salt, iterations, 32, "sha256");
  const clientKey = createHmac("sha256", saltedPassword).update("Client Key").digest();
  const storedKey = createHash("sha256").update(clientKey).digest();
  const clientFinalWithoutProof = `c=biws,r=${parts.r}`;
  const authMessage = `${clientFirstBare},${serverFirst},${clientFinalWithoutProof}`;
  const clientSignature = createHmac("sha256", storedKey).update(authMessage).digest();
  const proof = Buffer.alloc(32);
  for (let i = 0; i < 32; i++) proof[i] = clientKey[i] ^ clientSignature[i];
  return {
    clientFinal: `${clientFinalWithoutProof},p=${proof.toString("base64")}`,
    authMessage,
    saltedPassword
  };
}

function verifyServerSignature(saltedPassword, authMessage, serverFinal) {
  const serverKey = createHmac("sha256", saltedPassword).update("Server Key").digest();
  const expected = createHmac("sha256", serverKey).update(authMessage).digest();
  const value = serverFinal.split(",").find((part) => part.startsWith("v="));
  if (!expected.equals(Buffer.from(value.slice(2), "base64"))) {
    throw new Error("pg: SCRAM server signature mismatch");
  }
}

export async function connect(url, overrides = {}) {
  const config = {...parseUrl(url), ...overrides};
  const raw = await openSocket(config.host, config.port, config.ssl);
  const reader = new Reader(raw);

  // Startup message (no type byte): Int32 length + Int32 protocol + params.
  const params = Buffer.concat([
    cstring("user"), cstring(config.user),
    cstring("database"), cstring(config.database),
    cstring("client_encoding"), cstring("UTF8"),
    Buffer.from([0])
  ]);
  raw.write(Buffer.concat([int32(4 + 4 + params.length), int32(PROTOCOL_VERSION), params]));

  let saltedPassword = null;
  let authMessage = null;
  let scramNonce = null;
  let scramBare = null;

  for (;;) {
    const {type, payload} = await reader.next();
    if (type === "R") { // Authentication
      const kind = payload.readInt32BE(0);
      if (kind === 0) continue; // AuthenticationOk
      if (kind === 3) { // CleartextPassword
        raw.write(frame(0x70, cstring(config.password))); // 'p'
      } else if (kind === 5) { // MD5Password
        const salt = payload.subarray(4, 8).toString("hex");
        const inner = createHash("md5").update(config.password + config.user).digest("hex");
        raw.write(frame(0x70, cstring("md5" + createHash("md5").update(inner + salt).digest("hex"))));
      } else if (kind === 10) { // AuthenticationSASL
        const nonce = randomBytes(18).toString("hex");
        scramBare = `n=,r=${nonce}`;
        scramNonce = nonce;
        const clientFirst = `n,,${scramBare}`;
        raw.write(frame(0x70, Buffer.concat([
          cstring("SCRAM-SHA-256"),
          int32(clientFirst.length),
          Buffer.from(clientFirst, "utf8")
        ])));
      } else if (kind === 11) { // AuthenticationSASLContinue
        const serverFirst = asText(payload.subarray(4));
        const proof = scramProof(config.password, serverFirst, scramBare, scramNonce);
        saltedPassword = proof.saltedPassword;
        authMessage = proof.authMessage;
        raw.write(frame(0x70, Buffer.from(proof.clientFinal, "utf8")));
      } else if (kind === 12) { // AuthenticationSASLFinal
        verifyServerSignature(saltedPassword, authMessage, asText(payload.subarray(4)));
      } else {
        throw new Error("pg: unsupported authentication method " + kind);
      }
    } else if (type === "E") { // ErrorResponse during startup
      throw new Error("pg: " + errorText(payload));
    } else if (type === "Z") { // ReadyForQuery
      break;
    }
    // S ParameterStatus, K BackendKeyData, N NoticeResponse: ignored here.
  }

  return {
    query(sql) {
      // Simple query: the SQL string is null-terminated inside the payload.
      raw.write(frame(0x51, Buffer.concat([Buffer.from(sql, "utf8"), Buffer.from([0])])));
      return readResult(reader);
    },
    raw,
    async end() {
      raw.write(Buffer.from([0x58, 0, 0, 0, 4])); // 'X' Terminate
      raw.end();
    }
  };
}

function errorText(payload) {
  const fields = {};
  let offset = 0;
  while (offset < payload.length && payload[offset] !== 0) {
    const code = String.fromCharCode(payload[offset]);
    offset += 1;
    const end = payload.indexOf(0, offset);
    fields[code] = asText(payload.subarray(offset, end));
    offset = end + 1;
  }
  return `${fields.S || "ERROR"}: ${fields.M || "unknown error"}${fields.C ? " (" + fields.C + ")" : ""}`;
}

async function readResult(reader) {
  let fields = null;
  const rows = [];
  let error = null;
  for (;;) {
    const {type, payload} = await reader.next();
    if (type === "T") { // RowDescription
      const count = payload.readInt16BE(0);
      fields = [];
      let offset = 2;
      for (let i = 0; i < count; i++) {
        const end = payload.indexOf(0, offset);
        fields.push(asText(payload.subarray(offset, end)));
        offset = end + 1 + 18; // terminator + Int32 type OID, Int16 size, Int32 modifier, Int16 format
      }
    } else if (type === "D") { // DataRow
      const count = payload.readInt16BE(0);
      const row = [];
      let offset = 2;
      for (let i = 0; i < count; i++) {
        const length = payload.readInt32BE(offset);
        offset += 4;
        if (length === -1) row.push(null);
        else {
          row.push(asText(payload.subarray(offset, offset + length)));
          offset += length;
        }
      }
      rows.push(row);
    } else if (type === "C") { // CommandComplete
      // tag recorded by callers via rows/tag if needed
    } else if (type === "E") { // ErrorResponse
      error = new Error("pg: " + errorText(payload));
    } else if (type === "Z") { // ReadyForQuery
      if (error) throw error;
      return {rows, fields: fields || []};
    }
    // S ParameterStatus, N NoticeResponse: ignored.
  }
}

// Escaped SQL literals. standard_conforming_strings is on by default, so
// doubling the single quotes is the complete escape; JSON travels as text
// and is cast to jsonb at the call site.
export const lit = (value) => {
  if (value === null || value === undefined) return "null";
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  return "'" + String(value).replace(/'/g, "''") + "'";
};
export const jsonLit = (value) => (value === null || value === undefined ? "null" : lit(JSON.stringify(value)) + "::jsonb");

export async function transaction(client, run) {
  await client.query("begin");
  try {
    const result = await run(client);
    await client.query("commit");
    return result;
  } catch (err) {
    try {
      await client.query("rollback");
    } catch (ignored) {}
    throw err;
  }
}
