FROM node:24-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

# 테스트 컨테이너: 소스 전체 + 개발 의존성
FROM deps AS dev
COPY . .

FROM dev AS build
RUN npm run build

# 실행 컨테이너: 마이그레이션 뒤 next start (오래 사는 Node 프로세스)
FROM build AS runner
ENV NODE_ENV=production
# root로 돌리지 않는다. 실행 중 쓰는 곳은 .next(캐시)뿐이라 그 폴더만 node 사용자에게 주고, 나머지는 읽기 전용.
RUN chown -R node:node /app/.next
USER node
EXPOSE 3000
# exec: 셸이 아니라 Next가 PID 1이 되어 종료 신호(SIGTERM)를 바로 받는다.
CMD ["sh", "-c", "npm run db:migrate && exec ./node_modules/.bin/next start"]
