'use strict';
// What Windows needs in its registry to list Minimail among its mail apps and
// to hand it mailto: links. Pure data — main.js writes it on first run, and the
// uninstaller (build/installer.nsh) takes it back. The layout is the one mail
// clients register with (Thunderbird, Proton Mail): a client under
// Software\Clients\Mail, named in RegisteredApplications, and one ProgId for
// the mailto protocol.
//
// Windows keeps the user's actual choice where no program may write it, so this
// only puts Minimail on the list. Choosing it is a click in Windows Settings.

const CLIENT_KEY = 'Software\\Clients\\Mail\\Minimail';
const PROG_ID = 'Minimail.Url.mailto';
const REGISTERED_KEY = 'Software\\RegisteredApplications';

// A protocol handler: the description, what makes it a protocol, and the
// command that runs for one of its links.
function protocolEntries(base, command, icon, friendlyName) {
  return [
    [base, '', 'URL:MailTo Protocol'],
    ...(friendlyName ? [[base, 'FriendlyTypeName', friendlyName]] : []),
    [base, 'URL Protocol', ''],
    [base, 'EditFlags', 2],
    [`${base}\\DefaultIcon`, '', icon],
    [`${base}\\shell\\open\\command`, '', command],
  ];
}

// [key under HKCU, value name ('' is the key's own default value), data]
// A number is a DWORD, anything else a string.
//
//   exe          the installed Minimail.exe
//   description  one line shown for the app in Windows
//   root         everything is written under this key instead (the tests)
function mailClientEntries({ exe, description, root = '' }) {
  const under = (key) => (root ? `${root}\\${key}` : key);
  const command = `"${exe}" "%1"`;
  const icon = `"${exe}",0`;
  const progId = `Software\\Classes\\${PROG_ID}`;
  return [
    [under(CLIENT_KEY), '', 'Minimail'],
    [under(CLIENT_KEY), 'LocalizedString', 'Minimail'],
    [under(`${CLIENT_KEY}\\DefaultIcon`), '', icon],
    [under(`${CLIENT_KEY}\\shell\\open\\command`), '', `"${exe}"`],
    [under(`${CLIENT_KEY}\\Capabilities`), 'ApplicationName', 'Minimail'],
    [under(`${CLIENT_KEY}\\Capabilities`), 'ApplicationDescription', description],
    [under(`${CLIENT_KEY}\\Capabilities\\UrlAssociations`), 'mailto', PROG_ID],
    ...protocolEntries(under(`${CLIENT_KEY}\\Protocols\\mailto`), command, icon),
    [under(REGISTERED_KEY), 'Minimail', `${CLIENT_KEY}\\Capabilities`],
    [under(progId), '', 'URL:Email link'],
    [under(progId), 'FriendlyTypeName', 'Email link'],
    [under(progId), 'URL Protocol', ''],
    [under(`${progId}\\DefaultIcon`), '', icon],
    [under(`${progId}\\shell\\open\\command`), '', command],
    // The fallback every mail app writes when it is installed, used while
    // Windows has no stored choice for mailto.
    ...protocolEntries(under('Software\\Classes\\mailto'), command, icon, 'Email link'),
  ];
}

module.exports = { mailClientEntries, CLIENT_KEY, PROG_ID };
