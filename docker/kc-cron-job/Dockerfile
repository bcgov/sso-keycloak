FROM node:26.14.0-alpine

RUN npm install --global --ignore-scripts yarn@1.22.22

WORKDIR /usr/src/app

COPY package.json yarn.lock ./

RUN yarn install --frozen-lockfile --ignore-scripts

COPY *.js ./
COPY utils ./utils
