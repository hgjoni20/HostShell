const express = require('express');
const cors = require('cors');
const path = require('path');
const deployRoutes = require('./src/routes/deployRoutes');
const { proxyToService } = require('./src/controllers/deployController');
const { errorHandler } = require('./src/middlewares/errorHandler');
const { startContainerMonitor } = require('./src/services/healthService');

const app = express();
const PORT = process.env.PORT || 4000;

app.use(cors());

// Reverse proxy i brendshëm për testimin e aplikacioneve në Codespaces / localhost
app.use('/preview/:name', proxyToService);

app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));
app.use('/api', deployRoutes);

app.use(errorHandler);

app.listen(PORT, '0.0.0.0', () => {
    console.log(`🚀 Mini-PaaS Engine aktiv në http://0.0.0.0:${PORT}`);
    startContainerMonitor(30000);
});