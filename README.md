# Flota API — Backend

Gestión de camionetas y maquinaria pesada: consumo de combustible, horas/km, gastos con
foto de boleta, ingresos, utilidad por vehículo, chat interno y notificaciones.

Stack: Node.js + TypeScript + Express + Prisma + MySQL + Socket.IO + Gemini + Firebase (push).

## 1. Requisitos en el servidor

- Node.js 20 o superior
- MySQL 8 (o MariaDB 10.6+)
- PM2 para mantener el proceso vivo: `npm i -g pm2`
- Nginx como proxy inverso (opcional pero recomendado)

## 2. Instalación

```bash
cd flota-backend
npm install
cp deploy/env.produccion.ejemplo .env   # editar DATABASE_URL, JWT_SECRET, GEMINI_API_KEY
```

Crear la base de datos en MySQL:

```sql
CREATE DATABASE flota CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER 'flota'@'localhost' IDENTIFIED BY 'clave_segura';
GRANT ALL PRIVILEGES ON flota.* TO 'flota'@'localhost';
```

Crear tablas y datos de prueba:

```bash
npx prisma db push                      # crea todas las tablas desde prisma/schema.prisma
npm run seed                            # admin + conductor + 2 vehículos
npm run dev                             # arranca en http://localhost:4000
```

Usuarios de prueba (DNI / clave): admin `10000001 / admin1234`, conductor `10000002 / 1234`.

## 3. Probar la API (Postman, Insomnia o curl)

```bash
# Login
curl -X POST http://localhost:4000/auth/login -H "Content-Type: application/json" \
  -d '{"dni":"10000001","clave":"admin1234"}'
# -> { "token": "...", "usuario": {...} }

# Listar vehículos (usar el token)
curl http://localhost:4000/vehiculos -H "Authorization: Bearer TOKEN"

# Registrar el día de la camioneta
curl -X POST http://localhost:4000/registros -H "Authorization: Bearer TOKEN" -H "Content-Type: application/json" \
  -d '{"vehiculoId":1,"fecha":"2026-10-17","lecturaInicial":85000,"lecturaFinal":85240}'

# Registrar gasto de combustible con foto
curl -X POST http://localhost:4000/gastos -H "Authorization: Bearer TOKEN" \
  -F vehiculoId=1 -F fecha=2026-10-17 -F categoria=COMBUSTIBLE -F monto=180 -F galones=10 -F precioGalon=18 \
  -F fotos=@boleta.jpg

# Pedir a Gemini que lea una boleta (devuelve campos sugeridos)
curl -X POST http://localhost:4000/gastos/leer-boleta -H "Authorization: Bearer TOKEN" -F foto=@boleta.jpg

# Reporte del mes (agregar &ia=1 para observaciones redactadas por Gemini)
curl "http://localhost:4000/reportes/resumen?desde=2026-10-01&hasta=2026-10-31" -H "Authorization: Bearer TOKEN"
```

## 4. Endpoints

| Método | Ruta | Quién | Descripción |
|---|---|---|---|
| POST | /auth/login | todos | Login con DNI (8 dígitos) + clave |
| GET | /auth/me | todos | Datos de la sesión |
| POST | /auth/fcm-token | todos | Registrar token push del celular |
| GET/POST | /usuarios | control | Listar / crear usuarios |
| PATCH | /usuarios/:id/clave | control | Resetear clave |
| GET/POST/PUT/DELETE | /vehiculos | control (GET: todos) | CRUD de vehículos y maquinaria |
| GET/POST | /registros | todos | Lectura diaria km/horas (upsert por vehículo+día) |
| GET/POST | /gastos | todos | Gastos con fotos (multipart) |
| POST | /gastos/leer-boleta | todos | OCR con Gemini |
| PATCH | /gastos/:id/revision | control | Aprobar / rechazar |
| GET | /chat/conversaciones | todos | Lista con no leídos |
| GET | /chat/conversaciones/:id/mensajes | todos | Historial (paginado) |
| POST | /chat/directa, /chat/grupo | todos / control | Abrir conversación |
| GET | /reportes/resumen | control | Por vehículo: gasto, ingreso, utilidad, costo/km, rendimiento |
| GET | /reportes/diario | control | Serie día a día (gráficos) |
| GET | /reportes/alertas | control | Mantenimientos y documentos por vencer |
| GET | /notificaciones | todos | Últimas 50 notificaciones + no leídas |
| PATCH | /notificaciones/:id/leida | todos | Marcar una como leída |
| POST | /notificaciones/leer-todas | todos | Marcar todas como leídas |
| POST | /notificaciones/revisar-asistencia | control | Forzar ahora la revisión de tardanzas |

**Control de asistencia:** cada minuto el servidor revisa si, pasada la hora de entrada + tolerancia
(`HORA_ENTRADA=08:00`, `TOLERANCIA_MINUTOS=15` en `.env` → 08:15), algún conductor activo no marcó
"Iniciar jornada". Si es así notifica (una vez al día) al conductor y a todos los ADMIN/ENCARGADO.
Si luego marca tarde, los jefes reciben otro aviso con la hora real. Días laborables en `DIAS_LABORALES`
(0=domingo … 6=sábado, por defecto lunes a sábado), zona horaria en `ZONA_HORARIA` (America/Lima).

Socket.IO (conectar con `io(url, { auth: { token } })`):

- Emitir `mensaje:enviar` `{ conversacionId, texto, adjuntoUrl? }` → todos reciben `mensaje:nuevo`
- Emitir `conversacion:leida` `conversacionId`
- Emitir `escribiendo` `conversacionId`
- Recibir `notificacion` (push en vivo cuando el usuario está conectado)

## 5. Subir al servidor (producción)

Requisitos: Node.js 20+, MySQL 8, PM2 y Nginx (ver sección 1), y un dominio o subdominio
apuntando al servidor (ej. `flota.tudominio.com`). La app Android exige **https**.

**Qué subir** (todo lo demás se genera en el servidor):

```
package.json  package-lock.json  tsconfig.json
src/  prisma/  public/  deploy/  README.md
```

No subir: `node_modules/`, `dist/`, `.env`, `uploads/`, `privado/`, `logs/`, `app-nativa/`.

**Primera instalación** (en la carpeta del proyecto, en el servidor):

```bash
npm ci                                   # instala dependencias exactas
cp deploy/env.produccion.ejemplo .env    # completar: base de datos, JWT_SECRET, dominio, GEMINI_API_KEY
mkdir -p /var/www/flota-data/uploads /var/www/flota-data/privado   # carpetas de UPLOADS_DIR y PRIVADOS_DIR
npx prisma db push                       # crea todas las tablas en la base vacía
npm run build                            # compila a dist/
node dist/scripts/crearAdmin.js --dni 45678912 --nombre "Tu Nombre" --celular 987654321 --clave "UnaClaveSegura"
pm2 start deploy/ecosystem.config.cjs    # arranca y reinicia solo si se cae
pm2 save && pm2 startup
```

> Usa `prisma db push`, **no** `prisma migrate deploy`: la carpeta `prisma/migrations` no incluye
> las tablas más nuevas (taller, contratos, fallas, mantenimiento…) y la base quedaría incompleta.
> No ejecutes `npm run seed` en producción: crea usuarios de ejemplo con claves débiles.

Nginx: copiar `deploy/nginx-flota.conf` a `/etc/nginx/sites-available/flota`, cambiar `flota.TUDOMINIO.com`,
activarlo y sacar el certificado:

```bash
sudo ln -s /etc/nginx/sites-available/flota /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
sudo certbot --nginx -d flota.tudominio.com
```

Comprobar: `https://flota.tudominio.com` abre el login en el navegador.

**Actualizar** después de cambios:

```bash
npm ci && npx prisma db push && npm run build && pm2 restart flota
```

**App Android:** en `app-nativa/gradle.properties` poner `FLOTA_URL_RELEASE=https://flota.tudominio.com/`
y generar la APK firmada (ver `app-nativa/LEEME.md`).

Copias de seguridad: la base MySQL (`mysqldump`) y la carpeta `/var/www/flota-data` (fotos y documentos).
