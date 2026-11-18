# Përdor imazhin zyrtar dhe të lehtë të Node.js
FROM node:20-alpine

# Vendos direktorinë e punës brenda kontejnerit
WORKDIR /app

# Kopjo skedarët e varësive fillimisht për të shfrytëzuar cache-in e Docker
COPY package*.json ./

# Instalo vetëm varësitë e prodhimit
RUN npm install --production

# Kopjo pjesën tjetër të kodit të projektit
COPY . .

# Krijo dhe siguro direktorinë e databazës
RUN mkdir -p /app/data

# Ekspozo portën e aplikacionit
EXPOSE 4000

# Komanda për të nisur serverin
CMD ["node", "server.js"]
