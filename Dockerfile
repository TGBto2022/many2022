# 盈熠堂 · 微信云托管镜像
# 服务端是零第三方依赖的 Node 服务（node:sqlite + 原生 http）
FROM node:22-slim

WORKDIR /app

COPY server/package*.json ./server/
RUN cd server && (npm ci --omit=dev || npm install --omit=dev) || true

COPY . /app

# 首次启动的数据：打包时把现网库放进 /app/seed，
# 容器第一次跑（挂载盘还是空的）会自动复制过去，数据一条不少。
RUN mkdir -p /app/data /app/seed /app/upload && \
    if [ -f /app/data/yyt.db ]; then cp -f /app/data/yyt.db /app/seed/yyt.db; fi

ENV NODE_ENV=production \
    PORT=80 \
    HOST=0.0.0.0

EXPOSE 80

HEALTHCHECK --interval=30s --timeout=5s --start-period=25s --retries=3 \
  CMD node -e "require('http').get('http://127.0.0.1:'+(process.env.PORT||80)+'/api/app/config',r=>process.exit(r.statusCode<500?0:1)).on('error',()=>process.exit(1))"

# 挂载盘为空时先用 seed 里的库初始化，再启动
CMD ["sh", "-c", "mkdir -p /app/data /app/upload; if [ ! -f /app/data/yyt.db ] && [ -f /app/seed/yyt.db ]; then cp /app/seed/yyt.db /app/data/yyt.db; echo '[boot] seeded db'; fi; exec node server/src/index.js"]
