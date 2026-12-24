const METHODS = ['log', 'info', 'warn', 'error', 'debug'];

/**
 * libsignal, the encryption library under Baileys, prints a whole session when it opens
 * or closes one, private keys included, and has no setting to stop it. Print the message
 * without the session.
 */
export function hideWhatsAppKeys(target = console) {
  for (const method of METHODS) {
    const print = target[method].bind(target);
    target[method] = (...args) =>
      print(
        ...args.map((arg) =>
          arg?.constructor?.name === 'SessionEntry' ? '[session hidden]' : arg
        )
      );
  }
}
