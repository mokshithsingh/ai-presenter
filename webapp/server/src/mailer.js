import nodemailer from 'nodemailer';

const RECHECK_MS = 60_000;

/**
 * How sign-in codes reach people.
 *   ready    Gmail accepted the address and app password
 *   failed   Gmail is set up but refused, or can't be reached
 *   log      not set up, and running on localhost: codes go to the server log
 *   off      not set up, and online: emailed codes are switched off
 */
export function createMailer(config, transport) {
  if (!config.gmail) {
    const mode = config.isLocal ? 'log' : 'off';
    return {
      async mode() { return mode; },
      async sendCode(email, code) {
        if (mode === 'log') console.log(`\n  Sign-in code for ${email}: ${code}\n`);
      },
    };
  }

  const { address, password } = config.gmail;
  const smtp = transport ?? nodemailer.createTransport({
    host: 'smtp.gmail.com',
    port: 465,
    secure: true,
    auth: { user: address, pass: password },
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
  });

  let checked = null;
  let checkedAt = 0;
  async function verify() {
    try {
      await smtp.verify();
      console.log('Gmail is ready to send sign-in codes.');
      return 'ready';
    } catch (err) {
      console.error(`Gmail did not accept the sign-in: ${err.message}`);
      return 'failed';
    }
  }

  return {
    async mode() {
      const stale = Date.now() - checkedAt > RECHECK_MS;
      if (!checked || (stale && (await checked) === 'failed')) {
        checkedAt = Date.now();
        checked = verify();
      }
      return checked;
    },
    async sendCode(email, code) {
      await smtp.sendMail({
        from: { name: 'Lectern', address },
        to: email,
        subject: `Your Lectern sign-in code is ${code}`,
        text: 'Hello,\n\n'
          + `Somebody, hopefully you, asked to sign in to Lectern with this address. Your code is ${code}. `
          + 'Type it into the page where you asked for it. It works for 10 minutes.\n\n'
          + 'If it was not you, you can ignore this email. Nobody can sign in without the code.\n\n'
          + 'Lectern\n',
        headers: { 'Auto-Submitted': 'auto-generated' },
      });
    },
  };
}
