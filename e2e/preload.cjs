// Loaded before the app in end-to-end tests. Three jobs:
// 1. Clock: the server's time is real time plus an offset, so a test can jump past a cutoff.
// 2. Outside services: every https call goes to the stand-in server in this process (see outside.mjs).
// 3. Safety: any other connection that would leave this machine is refused and recorded.
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');

const RealDate = Date;
const e2e = (globalThis.__e2e = { offset: Number(process.env.E2E_CLOCK_OFFSET || 0), outsidePort: 0, refused: [] });
globalThis.Date = class Date extends RealDate {
  constructor(...args) {
    if (args.length) super(...args);
    else super(RealDate.now() + e2e.offset);
  }
  static now() {
    return RealDate.now() + e2e.offset;
  }
};
e2e.realNow = () => RealDate.now();

const local = (host) => !host || host === 'localhost' || host === '::1' || /^(::ffff:)?127\./.test(host);

const toStandIn = (args) => {
  let [url, options, cb] = args;
  if (typeof url === 'string' || url instanceof URL) {
    const u = new URL(url);
    if (typeof options === 'function') [options, cb] = [{}, options];
    options = { ...options, hostname: u.hostname, path: u.pathname + u.search };
  } else {
    [options, cb] = [url, options];
  }
  const host = options.hostname || options.host || '';
  return [
    {
      method: options.method,
      path: options.path,
      timeout: options.timeout,
      signal: options.signal,
      host: '127.0.0.1',
      port: e2e.outsidePort,
      headers: { ...(options.headers?.toJSON?.() ?? options.headers), 'x-outside-host': host },
      auth: options.auth
    },
    cb
  ];
};
https.request = (...args) => http.request(...toStandIn(args));
https.get = (...args) => {
  const req = https.request(...args);
  req.end();
  return req;
};

const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const target = typeof first === 'object' ? first : { port: first, host: typeof args[1] === 'string' ? args[1] : undefined };
  if (!target?.path && !local(target?.host)) {
    e2e.refused.push(`${target.host}:${target.port}`);
    process.nextTick(() => this.destroy(new Error(`end-to-end tests refuse outside connections: ${target.host}`)));
    return this;
  }
  return connect.apply(this, args);
};

// The app listens on every address in production. Tests keep it on this machine only.
const listen = net.Server.prototype.listen;
net.Server.prototype.listen = function (port, ...rest) {
  if (typeof port === 'number' || /^\d+$/.test(port)) {
    const cb = rest.find((r) => typeof r === 'function');
    return listen.call(this, Number(port), '127.0.0.1', cb);
  }
  return listen.call(this, port, ...rest);
};
