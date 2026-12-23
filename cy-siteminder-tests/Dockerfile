FROM cypress/base:16.18.0

WORKDIR /e2e

COPY package.json yarn.lock tsconfig.json /e2e/

ENV CI=1

RUN npm install --global --ignore-scripts yarn@1.22.22 \
    && yarn install --frozen-lockfile --ignore-engines --ignore-scripts \
    && yarn cypress install

COPY cypress.config.ts /e2e/

COPY .env /e2e/

ADD cypress /e2e/cypress

ENTRYPOINT ["npm", "run"]

CMD ["cy:run"]
