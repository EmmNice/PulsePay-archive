FROM node:20-slim

WORKDIR /app

COPY package*.json ./

RUN npm install

COPY . .

RUN ./node_modules/.bin/tsx script/build.ts

EXPOSE 5000

CMD ["node", "dist/index.cjs"]
