# Корневой сертификат для MAX API

`russian-trusted-root-ca.crt` — открытый корневой сертификат (не ключ). MAX API отдаёт цепочку от Russian Trusted Sub CA, которая ведёт к этому корню; в стандартном наборе Node его нет, поэтому образ бота добавляет его через `NODE_EXTRA_CA_CERTS`.

- Источник: https://gu-st.ru/content/Other/doc/russian_trusted_root_ca.cer
- Субъект: `CN=Russian Trusted Root CA, O=The Ministry of Digital Development and Communications, C=RU`
- SHA-256: `D2:6D:2D:02:31:B7:C3:9F:92:CC:73:85:12:BA:54:10:35:19:E4:40:5D:68:B5:BD:70:3E:97:88:CA:8E:CF:31`

Проверку TLS не отключать (`NODE_TLS_REJECT_UNAUTHORIZED=0` нельзя).
