FROM node:24-alpine AS builder

# 安装 pnpm
RUN corepack enable && corepack prepare pnpm@latest --activate

WORKDIR /app

# 复制依赖配置
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/shared/package.json ./packages/shared/
COPY apps/frontend/package.json ./apps/frontend/

# 安装依赖
RUN pnpm install --frozen-lockfile

# 复制源码
COPY packages/shared ./packages/shared
COPY apps/frontend ./apps/frontend

# 构建 shared 包和前端
RUN pnpm --filter @opz-hub/shared build && \
    pnpm --filter @opz-hub/frontend build

# 生产镜像
FROM node:24-alpine

RUN corepack enable && corepack prepare pnpm@latest --activate

WORKDIR /app

# 只复制必要文件
COPY --from=builder /app/package.json /app/pnpm-lock.yaml /app/pnpm-workspace.yaml ./
COPY --from=builder /app/packages/shared/package.json ./packages/shared/
COPY --from=builder /app/apps/frontend/package.json ./apps/frontend/

# 安装生产依赖
RUN pnpm install --frozen-lockfile --prod

# 复制构建产物
COPY --from=builder /app/apps/frontend/dist ./apps/frontend/dist

WORKDIR /app/apps/frontend

# 暴露端口
EXPOSE 5173

# 启动预览服务器
CMD ["pnpm", "preview"]
