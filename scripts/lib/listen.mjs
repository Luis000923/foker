// Local servers of scripts and tests. `listen(0)` may give a port that `fetch` refuses to open (Fetch standard, port
// blocking), when the ephemeral range of the system includes one. The product has the same list, and a test keeps both
// equal: packages/autofoker/src/migration/ports.ts.

export const BLOCKED_PORTS = new Set([
  0, 1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104, 109, 110,
  111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532,
  540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061,
  6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

/**
 * Listens on a port that `fetch` can open. A rejected server stays open until the good one is found, so the system
 * cannot give the same port again, and no port is released before it is used.
 *
 * @template {import('node:net').Server} S
 * @param {() => S} create A new server, not listening yet. Called once for each attempt.
 * @param {object} [options]
 * @param {string} [options.host]
 * @param {number} [options.attempts]
 * @param {number[]} [options.first] For tests: ports to ask for before the system chooses.
 * @param {(port: number) => boolean} [options.blocked] For tests: which ports to reject.
 * @returns {Promise<{ server: S; port: number }>}
 */
export async function listenFetchable(create, options = {}) {
  const { host = '127.0.0.1', attempts = 32, first = [], blocked = (port) => BLOCKED_PORTS.has(port) } = options;
  /** @type {S[]} */
  const rejected = [];
  try {
    for (let i = 0; i < attempts; i++) {
      const server = create();
      await new Promise((done, fail) => {
        server.once('error', fail);
        server.listen(first[i] ?? 0, host, () => {
          server.off('error', fail);
          done(undefined);
        });
      });
      const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
      if (!blocked(port)) return { server, port };
      rejected.push(server);
    }
    const ports = rejected.map((s) => /** @type {import('node:net').AddressInfo} */ (s.address()).port);
    throw new Error(`no port that fetch can open after ${attempts} attempts; refused: ${ports.join(', ')}`);
  } finally {
    await Promise.all(rejected.map((server) => new Promise((done) => server.close(done))));
  }
}
