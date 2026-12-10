module.exports = {
  apps: [
    {
      name: 'cliphunt',
      script: 'server/index.js',
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      watch: false,
      max_memory_restart: '2G',
      kill_timeout: 5000,
      env: {
        NODE_ENV: 'production',
        PORT: 3000,
      },
      error_file: 'data/logs/err.log',
      out_file: 'data/logs/out.log',
      merge_logs: true,
      time: true,
    },
  ],
};
