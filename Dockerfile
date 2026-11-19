# node version
FROM node:22-alpine

# installing the building tools & git/docker-cli
RUN apk add --no-cache git python3 make g++ build-base docker-cli

# setup the directoyes
WORKDIR /app

# copying package files
COPY package*.json ./

# install dependencies
RUN npm ci --omit=dev

# copy the other part of the code
COPY . .

# create the database directory
RUN mkdir -p /app/data

# expose the port
EXPOSE 4000

# starting command
CMD ["node", "server.js"]