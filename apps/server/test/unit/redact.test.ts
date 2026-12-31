import { describe, expect, it } from 'vitest'
import { createRedactor, redactUrls } from '#/security/redact.ts'

// What programs make of a secret in what they print, and what an address loses before it leaves the server
// (security/redact.ts). The texts are what psql, Go, Python, PHP, Docker and others really print.

describe('createRedactor', () => {
  const hidden: [what: string, secret: string, text: string, shown: string][] = [
    [
      'pasted with its line end',
      's3cr3tpw\n',
      'login failed for app:s3cr3tpw',
      'login failed for app:••••••',
    ],
    [
      'quoted by Docker, as Go does',
      'a"b&c/d-W0rd',
      'exec: "server --password=a\\"b&c/d-W0rd": executable file not found in $PATH',
      'exec: "server --password=••••••": executable file not found in $PATH',
    ],
    ['in JSON written by Go', 'p<a&b>W0rd', '{"pw":"p\\u003ca\\u0026b\\u003eW0rd"}', '{"pw":"••••••"}'],
    ['in JSON written by PHP', 'q7Zx/9vKb', '{"pw":"q7Zx\\/9vKb"}', '{"pw":"••••••"}'],
    [
      'encoded by Python',
      'Pa$$w0rd!',
      'Max retries exceeded with url: /v1/ping?api_key=Pa%24%24w0rd%21',
      'Max retries exceeded with url: /v1/ping?api_key=••••••',
    ],
    ['encoded by JavaScript', 'open sesame!', 'q=open%20sesame!&n=1', 'q=••••••&n=1'],
    ['encoded by PHP', 'open sesame!', 'q=open%20sesame%21&n=1', 'q=••••••&n=1'],
    ['encoded in a form', 'open sesame!', 'q=open+sesame%21&n=1', 'q=••••••&n=1'],
    [
      'an address, printed with another scheme',
      'postgres://app:s3cr3tpw@db/app',
      "Could not parse SQLAlchemy URL from string 'postgresql://app:s3cr3tpw@db/app'",
      "Could not parse SQLAlchemy URL from string 'postgresql://app:••••••@db/app'",
    ],
    [
      'cut at a slash, taken for the port by psql',
      'Qm7vT2kL/x9cW',
      'invalid integer value "Qm7vT2kL" for connection option "port"',
      'invalid integer value "••••••" for connection option "port"',
    ],
    [
      'the same in an address that is secret, by Go',
      'postgres://app:Qm7vT2kL/x9cW@db:5432/app',
      'parse "postgres://app:Qm7vT2kL/x9cW@db:5432/app": invalid port ":Qm7vT2kL" after host',
      'parse "••••••": invalid port ":••••••" after host',
    ],
    [
      'cut at an @, taken for the host by psql',
      'Winter@2026!',
      'could not translate host name "2026!@db" to address',
      'could not translate host name "••••••@db" to address',
    ],
  ]
  for (const [what, secret, text, shown] of [
    ...hidden,
    ...(['pa/Zx9vKb', 'pa?Zx9vKb', 'pa#Zx9vKb', 'pa@Zx9vKb'] as const).map(
      (secret): (typeof hidden)[number] => [
        `cut at its ${secret[2]}`,
        secret,
        'no host Zx9vKb, no port pa',
        'no host ••••••, no port pa',
      ],
    ),
    [
      'with an @ in an address, printed with another scheme',
      'postgres://app:Winter@2026@db/x',
      'postgresql://app:Winter@2026@db/x',
      'postgresql://app:••••••@db/x',
    ],
    [
      'with a slash in an address, printed with another scheme',
      'postgres://app:pa/ss-12@db/x',
      'postgresql://app:pa/ss-12@db/x',
      'postgresql://app:••••••@db/x',
    ],
    [
      'of a mail account, that reads as a name',
      'smtp://shop@example.nl:geheim2024@smtp.example.nl',
      "auth: { user: 'shop@example.nl', pass: 'geheim2024' }",
      "auth: { user: 'shop@example.nl', pass: '••••••' }",
    ],
    [
      'of an address without a user',
      'redis://:s3cr3tpw@redis:6379',
      'rediss://:s3cr3tpw@redis:6380',
      'rediss://:••••••@redis:6380',
    ],
    [
      'whose user name is a mail address',
      'smtp://shop@example.nl:Qm7^vT2kL@smtp.example.nl:587',
      'no login at smtps://shop@example.nl:Qm7^vT2kL@smtp.example.nl:465',
      'no login at smtps://shop@example.nl:••••••@smtp.example.nl:465',
    ],
    [
      'of sixteen letters, as an app password of a mail account',
      'smtp://me:qzjxkvwpmhbtrlsd@smtp.example.nl',
      "auth: { user: 'me', pass: 'qzjxkvwpmhbtrlsd' }",
      "auth: { user: 'me', pass: '••••••' }",
    ],
    [
      'in the path of a webhook, printed apart from its host by Python',
      'https://hooks.slack.com/services/T0AB/B0CD/x7YqLm92KdPw',
      "HTTPSConnectionPool(host='hooks.slack.com', port=443): Max retries exceeded with url: /services/T0AB/B0CD/x7YqLm92KdPw",
      "HTTPSConnectionPool(host='hooks.slack.com', port=443): Max retries exceeded with url: /services/T0AB/B0CD/••••••",
    ],
    [
      'in the path of a webhook whose query was hidden before',
      'https://api.telegram.org/bot8123456789:AAHq7xLm92KdPw/sendMessage?chat_id=1',
      'Post "https://api.telegram.org/bot8123456789:AAHq7xLm92KdPw/sendMessage?••••••": dial tcp',
      'Post "https://api.telegram.org/bot8123456789:••••••/sendMessage?••••••": dial tcp',
    ],
    [
      'of a webhook, in the address of another version of its API',
      'https://discord.com/api/webhooks/1234567890/W-kX_9vTq7Lm2RdPzA4y',
      "url: 'https://discord.com/api/v10/webhooks/1234567890/W-kX_9vTq7Lm2RdPzA4y'",
      "url: 'https://discord.com/api/v10/webhooks/1234567890/••••••'",
    ],
    [
      'in the query of an address',
      'https://gotify.lan/message?token=AK.x7YqLm92KdPw',
      'Max retries exceeded with url: /message?token=AK.x7YqLm92KdPw',
      'Max retries exceeded with url: /message?token=••••••',
    ],
    [
      'of small letters and digits, longer than a name',
      'https://photos.example.nl/api/assets?key=a3f9c1d2e4b5a697',
      'GET /api/assets?key=a3f9c1d2e4b5a697 answered 403',
      'GET /api/assets?key=•••••• answered 403',
    ],
    [
      'that is a token in place of the user, as git names it',
      'https://ghp_x7YqLm92KdPw@github.com/me/notes.git',
      "could not read Password for 'https://ghp_x7YqLm92KdPw@github.com'",
      "could not read Password for 'https://••••••@github.com'",
    ],
    [
      'with a dot in it, cut at an @',
      'postgres://app:hQ4mW@xK9.vT2kL@db/app',
      'could not translate host name "xK9.vT2kL@db" to address',
      'could not translate host name "••••••@db" to address',
    ],
    [
      'cut at a colon, by Go',
      'postgres://app:Ab3x:Qm7vT/xx9@db:5432/x',
      'invalid port ":Qm7vT" after host',
      'invalid port ":••••••" after host',
    ],
    [
      'of an address with an @ in its query',
      'smtp://user:pw12345@smtp4dev:25/?from=alerts@home.lan',
      'no login with pw12345 at smtp4dev:25',
      'no login with •••••• at smtp4dev:25',
    ],
  ] as typeof hidden)
    it(`hides a secret ${what}`, () => expect(createRedactor([secret])(text)).toBe(shown))

  // an ordinary word would be hidden wherever it stands, and it can be the reason itself
  const readable: [secret: string, text: string][] = [
    ['postgres://postgres:postgres@db:5432/shop', 'pull access denied for postgres, no postgres://db'],
    ['mysql://root:changeme@db/x', 'changeme is no name for a database'],
    ['mysql://root:Password@db/x', 'Password authentication failed'],
    ['redis://:8080@redis', 'listen on 8080'],
    ['postgres://shop_app:shop_app@db/shop_app', 'database "shop_app" does not exist'],
    ['registry.lan/lic-8Kd72mQz/app:1', 'lookup registry.lan: no such host'],
    ['alerts@shop.example.nl', 'no certificate for shop.example.nl'],
    ['data/backups', 'mkdir /data: read-only file system'],
    ['jan/my-first_app:beta', 'my-first_app:beta is not there'],
    ['https://hooks.example.com/T0/B0/x7YqLm92KdPw', 'https://hooks.example.com/ is down'],
    ['https://photos.example.nl/api/v2/albums', 'GET /api/v2/albums answered 500'],
    ['https://nas.lan:8443/share/photos@2026', 'nas.lan:8443 refused /share/photos'],
    ['/etc/letsencrypt/live/jansen84.nl/privkey.pem', 'no DNS for cloud.jansen84.nl, /etc/letsencrypt/live'],
    ['/mnt/disk1/certs/grafana.key', 'mkdir /mnt/disk1/grafana: read-only file system'],
    ['jansen84@jansen84.nl', 'no access to ghcr.io/jansen84/app, no DNS for db.jansen84.nl'],
    ['~/.ssh/id_ed25519', 'Load key "/root/.ssh/id_ed25519": Permission denied'],
    ['postgres://n8n:Hd8xk2Lm@postgres:5432/n8n_data', 'mkdir /mnt/pool/n8n_data: permission denied'],
    ['https://api.telegram.org/bot8123456789:AAHq7xLm92KdPw/sendMessage', 'sendMessage failed'],
    ['{"type":"service_account","auth_uri":"https://a.example.com/o"}', '{"type":"error"}'],
    ['${{db.POSTGRES_PASSWORD}}', '${{db.POSTGRES_PASSWORD}} is not defined in service db'],
    [
      'postgres://app:${{db.POSTGRES_PASSWORD}}@db/app',
      '${{db.POSTGRES_PASSWORD}} is not defined in service db',
    ],
    ['smtp://me:Tk93xPq@smtp.office365.com:587/?from=me@example.nl', 'ETIMEDOUT smtp.office365.com:587'],
    ['-----BEGIN KEY-----\nMIIE/x86_64/vQIBADANBgkq\n-----END KEY-----', 'no image for linux/x86_64'],
  ]
  for (const [secret, text] of readable)
    it(`hides no ordinary word of ${JSON.stringify(secret)}`, () =>
      expect(createRedactor([secret])(text)).toBe(text))
})

describe('redactUrls', () => {
  const hidden: [text: string, shown: string][] = [
    [
      'no answer from postgres://app:hunter2@db:5432/shop',
      'no answer from postgres://app:••••••@db:5432/shop',
    ],
    ['redis://:hunter2@redis:6379/0', 'redis://:••••••@redis:6379/0'],
    ['amqp://guest:12345@rabbit:5672/', 'amqp://guest:••••••@rabbit:5672/'],
    ['redis://default:hunter2@[fd00::1]:6379', 'redis://default:••••••@[fd00::1]:6379'],
    ['mongodb+srv://u:hunter2@c.lan/x?retryWrites=true', 'mongodb+srv://u:••••••@c.lan/x?••••••'],
    // characters that should have been encoded are why a program quotes it
    [
      'parse "postgres://app:hun/ter#2@db:5432/x": invalid port',
      'parse "postgres://app:••••••@db:5432/x": invalid port',
    ],
    [
      'bad URI (is not URI?): "https://app:Winter@2026@api/x"',
      'bad URI (is not URI?): "https://app:••••••@api/x"',
    ],
    ['postgres://app:pa?ss@db/x', 'postgres://app:••••••@db/x'],
    [
      'bad URI (is not URI?): "postgres://app:2024#Win{x@db/x"',
      'bad URI (is not URI?): "postgres://app:••••••@db/x"',
    ],
    [
      'smtp://shop@example.nl:Qm7^vT@smtp.example.nl:587',
      'smtp://shop@example.nl:••••••@smtp.example.nl:587',
    ],
    // several, one inside another, and in JSON
    ['nats://a:pw1@n1:4222,nats://b:pw2@n2:4222', 'nats://a:••••••@n1:4222,nats://b:••••••@n2:4222'],
    ['http://proxy:8888/http://app:hunter2@api/x', 'http://proxy:8888/http://app:••••••@api/x'],
    ['http://proxy:8888/https://ghp_x7Yq@github.com/x', 'http://proxy:8888/https://••••••@github.com/x'],
    ['HTTPS://ghp_x7Yq@github.com/x?y=1#part', 'HTTPS://••••••@github.com/x?••••••#part'],
    ['https://rss.lan/?url=https://site.nl/feed&token=x7YqLm92', 'https://rss.lan/?••••••'],
    ['{"u":"mqtt://a:hunter2@mq","m":"a@b.nl"}', '{"u":"mqtt://a:••••••@mq","m":"a@b.nl"}'],
    // a token in place of the name
    [
      "could not read Password for 'https://ghp_x7Yq@github.com'",
      "could not read Password for 'https://••••••@github.com'",
    ],
    ['git+https://ghp_x7Yq@github.com/acme/lib.git', 'git+https://••••••@github.com/acme/lib.git'],
    ['jdbc:postgresql://db:5432/x?user=a@b.nl&password=hunter2', 'jdbc:postgresql://db:5432/x?••••••'],
    // on the web what follows the host stays, also with an @ in it
    [
      'git+https://oauth2:gl-x7Yq@git.lan/me/lib.git@v1.2',
      'git+https://oauth2:••••••@git.lan/me/lib.git@v1.2',
    ],
    ['https://u:hunter2@npm.lan/@acme/lib: 404', 'https://u:••••••@npm.lan/@acme/lib: 404'],
    ['https://app:q7Zx/9vKb@git.lan/a.git/', 'https://app:••••••@git.lan/a.git/'],
  ]
  for (const [text, shown] of hidden)
    it(`hides what gives access in ${text}`, () => {
      expect(redactUrls(text)).toBe(shown)
      // an error is masked where it is made, and again in the message
      expect(redactUrls(shown)).toBe(shown)
    })

  for (const text of [
    'tcp://db:5432: connection refused, mail admin@example.com',
    'http://web:8080/@scope/pkg and https://registry.npmjs.org/@scope/pkg/-/pkg-1.0.0.tgz',
    'http://[::1]:8080/@x',
    'mongodb://m1:27017,m2:27017/db',
    'ssh://git@github.com:22/acme/web.git',
    'postgres://app@db/x',
    'docker-image://docker.io/library/nginx:1.27@sha256:abcdef',
    'unix:///var/run/docker.sock',
    'is http://web:8080 up? Ask a@b.nl',
  ])
    it(`leaves ${text}`, () => expect(redactUrls(text)).toBe(text))

  it('takes no time for a long text without a space', () => {
    const t = performance.now()
    for (const piece of ['://', '://a:b', 'a://b:c?d', 'a.b-c', 'a:', '@', 'https://a@'])
      redactUrls(piece.repeat(200_000 / piece.length))
    redactUrls(`x://a:${'b'.repeat(200_000)}`)
    // a pattern that reads on from each "://" takes minutes for these
    expect(performance.now() - t).toBeLessThan(1000)
  })
})
