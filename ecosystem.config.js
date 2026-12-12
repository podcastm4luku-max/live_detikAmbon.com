module.exports = {
  apps: [
    {
      name: 'live-detikambon',
      script: 'server.js',
      cwd: __dirname,
      instances: 1,
      autorestart: true,
      watch: false,
      max_memory_restart: '1G',
      env: {
        NODE_ENV: 'production',
        WEB_PORT: 3000,
        RTMP_PORT: 1935,
        HTTP_MEDIA_PORT: 8000,
        STRICT_STREAM_KEYS: 'true'
      }
    }
  ]
};
