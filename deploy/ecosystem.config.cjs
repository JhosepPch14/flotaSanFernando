// PM2: mantiene el backend encendido y lo reinicia si se cae o si el servidor se reinicia.
// Uso (desde la carpeta del proyecto):  pm2 start deploy/ecosystem.config.cjs
module.exports = {
  apps: [
    {
      name: "flota",
      script: "dist/index.js",
      cwd: __dirname + "/..", // carpeta del proyecto: ahí se lee el .env
      instances: 1, // una sola instancia: socket.io y el control de asistencia no deben duplicarse
      autorestart: true,
      max_memory_restart: "500M",
      env: {
        NODE_ENV: "production",
        TZ: "America/Lima",
      },
    },
  ],
};
