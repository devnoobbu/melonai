import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  envDir: '..', // VITE_* values come from the project's .env (only VITE_-prefixed ones reach the browser)
  server: {
    port: 5173,
    proxy: { '/api': 'http://localhost:3001', '/artifacts': 'http://localhost:3001' },
  },
});
