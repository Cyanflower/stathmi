FROM node:24 AS base

# 安装 pnpm
RUN corepack enable && corepack prepare pnpm@latest --activate

WORKDIR /app

# 复制依赖配置
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/shared/package.json ./packages/shared/
COPY apps/backend/package.json ./apps/backend/

# 安装依赖（允许 nodejieba 构建脚本）
RUN node -e "const p=require('./package.json');p.pnpm={onlyBuiltDependencies:['nodejieba','esbuild']};require('fs').writeFileSync('package.json',JSON.stringify(p,null,2))" && \
    pnpm install --frozen-lockfile

# 复制源码
COPY packages/shared ./packages/shared
COPY apps/backend ./apps/backend

# 构建 shared 包
RUN pnpm --filter @opz-hub/shared build

# 设置工作目录
WORKDIR /app/apps/backend

# 暴露端口
EXPOSE 3000

# 默认启动后端，通过 CMD_TYPE 环境变量控制
# CMD_TYPE=backend: 启动 API 服务
# CMD_TYPE=syncer: 启动同步服务
CMD if [ "$CMD_TYPE" = "syncer" ]; then \
      cd /app && pnpm --filter @opz-hub/backend sync; \
    else \
      cd /app && pnpm --filter @opz-hub/backend dev; \
    fi
