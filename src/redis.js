import net from 'node:net';

/**
 * Lightweight zero-dependency Redis RESP2 Pub/Sub bus (G1).
 * When REDIS_URL is unset, operates strictly in-process.
 * When REDIS_URL is set, fans out events across multiple server instances.
 */
function encodeCommand(args) {
  let out = `*${args.length}\r\n`;
  for (const arg of args) {
    const s = String(arg);
    out += `$${Buffer.byteLength(s)}\r\n${s}\r\n`;
  }
  return out;
}

function createRespReader(onMessage) {
  let buf = Buffer.alloc(0);
  return (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length > 0) {
      const parsed = tryParse(buf);
      if (!parsed) break;
      buf = buf.subarray(parsed.consumed);
      onMessage(parsed.value);
    }
  };
}

function tryParse(buf) {
  const crlf = buf.indexOf('\r\n');
  if (crlf === -1) return null;
  const prefix = String.fromCharCode(buf[0]);
  const line = buf.subarray(1, crlf).toString('utf8');
  let offset = crlf + 2;

  if (prefix === '+' || prefix === '-' || prefix === ':') {
    return { value: prefix === ':' ? Number(line) : line, consumed: offset };
  }
  if (prefix === '$') {
    const len = Number(line);
    if (len === -1) return { value: null, consumed: offset };
    if (buf.length < offset + len + 2) return null;
    const value = buf.subarray(offset, offset + len).toString('utf8');
    return { value, consumed: offset + len + 2 };
  }
  if (prefix === '*') {
    const count = Number(line);
    if (count === -1) return { value: null, consumed: offset };
    const items = [];
    for (let i = 0; i < count; i++) {
      const item = tryParse(buf.subarray(offset));
      if (!item) return null;
      items.push(item.value);
      offset += item.consumed;
    }
    return { value: items, consumed: offset };
  }
  return { value: line, consumed: offset };
}

export function createHubBus({ redisUrl, channel = 'krikbuzz:demo', onEvent }) {
  if (!redisUrl) {
    return {
      mode: 'local',
      publish(event) {
        onEvent(event);
      },
      close() {},
    };
  }

  const u = new URL(redisUrl);
  const host = u.hostname || '127.0.0.1';
  const port = Number(u.port || 6379);
  const password = u.password ? decodeURIComponent(u.password) : null;
  const instanceId = `${process.pid}-${Math.random().toString(36).slice(2, 8)}`;

  let pub = null;
  let sub = null;
  let closed = false;

  const connectClient = (isSub) => {
    const sock = net.createConnection({ host, port });
    sock.setNoDelay(true);

    sock.on('connect', () => {
      if (password) sock.write(encodeCommand(['AUTH', password]));
      if (isSub) sock.write(encodeCommand(['SUBSCRIBE', channel]));
    });

    sock.on(
      'data',
      createRespReader((val) => {
        if (isSub && Array.isArray(val) && val[0] === 'message' && val[2]) {
          try {
            const envelope = JSON.parse(val[2]);
            onEvent(envelope.event);
          } catch {
            // ignore malformed pub/sub message
          }
        }
      })
    );

    sock.on('error', () => {});
    sock.on('close', () => {
      if (!closed) {
        setTimeout(() => {
          if (!closed) {
            if (isSub) sub = connectClient(true);
            else pub = connectClient(false);
          }
        }, 1000).unref();
      }
    });

    return sock;
  };

  pub = connectClient(false);
  sub = connectClient(true);

  return {
    mode: 'redis',
    instanceId,
    publish(event) {
      if (pub && pub.writable) {
        pub.write(encodeCommand(['PUBLISH', channel, JSON.stringify({ sender: instanceId, event })]));
      } else {
        onEvent(event);
      }
    },
    close() {
      closed = true;
      pub?.destroy();
      sub?.destroy();
    },
  };
}
