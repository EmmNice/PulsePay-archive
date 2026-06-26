FROM node:20-alpine

WORKDIR /app

COPY package*.json ./

RUN npm install

ENV PATH /app/node_modules/.bin:$PATH

COPY . .

RUN tsx script/build.ts

EXPOSE 5000

CMD ["node", "dist/index.cjs"]
