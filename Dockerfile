FROM node:22-slim
RUN apt-get update && apt-get install -y python3 make g++ && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package*.json ./
RUN npm ci
# The npm package's copy of fastText always reserves 120 MB, enough for 30 million words. Two weeks later fastText
# started sizing it to the model: https://github.com/facebookresearch/fastText/commit/add7db5
# Our model has 7,411 words, so 100,000 leaves plenty of room
RUN sed -i 's/MAX_VOCAB_SIZE = 30000000/MAX_VOCAB_SIZE = 100000/' node_modules/fasttext/fastText/src/dictionary.h && \
    npm --prefix node_modules/fasttext run build
COPY tsconfig.json ./
COPY src/ ./src/
COPY scripts/ ./scripts/
RUN npm run build
EXPOSE 8080
CMD ["node", "dist/index.js"]
