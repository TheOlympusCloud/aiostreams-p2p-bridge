FROM node:24-alpine
WORKDIR /app
# No npm dependencies: package.json and the sources are the whole app.
COPY package.json ./
COPY src ./src
USER node
EXPOSE 8099
CMD ["node", "src/index.js"]
