import nodemailer from 'nodemailer';

const escape = (s) => String(s).replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

const texts = {
  invite: {
    subject: 'Your access to the Societas Lucae website',
    intro: 'An account has been created for you to edit the Societas Lucae website.',
    button: 'Choose your password',
    note: 'This link works once and expires after 7 days.',
  },
  reset: {
    subject: 'Societas Lucae website: new password',
    intro: 'Here is the link to choose a new password for the Societas Lucae website.',
    button: 'Choose a new password',
    note: 'This link works once and expires after one hour. If you did not ask for it, you can ignore this e-mail.',
  },
};

export function createMailer(config) {
  const transport =
    config.smtp &&
    nodemailer.createTransport({
      host: config.smtp.host,
      port: config.smtp.port,
      secure: config.smtp.port === 465,
      requireTLS: config.smtp.port !== 465,
      auth: { user: config.smtp.user, pass: config.smtp.pass },
      connectionTimeout: 10_000,
      socketTimeout: 15_000,
    });

  return {
    enabled: Boolean(transport),
    async sendLink(user, kind, link) {
      if (!transport) return false;
      const t = texts[kind];
      await transport.sendMail({
        from: { name: 'Societas Lucae website', address: config.smtp.from },
        to: { name: user.name, address: user.email },
        subject: t.subject,
        text: `Hello ${user.name},\n\n${t.intro}\n\n${t.button}: ${link}\n\n${t.note}\n`,
        html: `<div style="font:16px/1.5 Arial,sans-serif;color:#1b1411;max-width:520px">
<p>Hello ${escape(user.name)},</p><p>${t.intro}</p>
<p><a href="${escape(link)}" style="display:inline-block;background:#2e5984;color:#fff;padding:11px 18px;border-radius:4px;text-decoration:none">${t.button}</a></p>
<p style="color:#5a6b7d;font-size:14px">${t.note}</p></div>`,
      });
      return true;
    },
  };
}
