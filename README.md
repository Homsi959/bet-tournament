1. Скопируй настройки командой `cp .env.example .env`.
2. Поставь зависимости через `npm ci`. Нужен Node.js 24 или новее.
3. Подними postgres и rabbitmq через `docker compose up -d --wait`.
4. Собери проект и накати миграцию через `npm run build && npm run db:migrate`.
5. Запусти `npm start`. Сервис будет на `http://localhost:3000`.
