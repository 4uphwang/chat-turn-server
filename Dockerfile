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
EXPOSE 3000
CMD ["sh", "-c", "npm run db:migrate && npm start"]
