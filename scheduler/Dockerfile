FROM node:22-slim

WORKDIR /app

COPY package*.json ./
COPY dist ./dist
COPY node_modules ./node_modules

EXPOSE 4000

CMD ["npm", "start"]
