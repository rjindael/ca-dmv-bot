FROM node:lts-alpine

WORKDIR /app
COPY . .

RUN npm ci --omit=dev
RUN npm install -g pm2

CMD ["pm2-runtime", "start", "pm2.json"]