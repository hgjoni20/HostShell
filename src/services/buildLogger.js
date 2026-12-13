const { appendBuildLog } = require('./dbService');

function sanitizeSecrets(text) {
    return String(text || '')
        .replace(/(https?|postgres(?:ql)?|mysql|redis|mongodb(?:\+srv)?):\/\/([^@\s/]+)@/gi, '$1://***@')
        .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1***');
}

function createBuildLogger(serviceName) {
    return {
        step(stage, message) {
            const clean = `[${stage}] ${sanitizeSecrets(message)}`;
            console.log(`[DEPLOY:${serviceName}] ${clean}`);
            appendBuildLog(serviceName, clean);
        },

        internal(rawLine) {
            if (!rawLine) return;
            console.log(`[DEPLOY:${serviceName}:RAW] ${sanitizeSecrets(rawLine)}`);
        },

        fail(stage, publicMessage, internalDetail = '') {
            if (internalDetail) {
                console.error(`[DEPLOY:${serviceName}:ERR:${stage}] ${sanitizeSecrets(internalDetail)}`);
            }
            const clean = `[FAILED] Stage [${stage}]: ${publicMessage}`;
            appendBuildLog(serviceName, clean);
            return clean;
        }
    };
}

function classifyError(stage, rawErrorText) {
    const text = String(rawErrorText || '');

    if (stage === 'INIT') {
        if (/docker\.sock|ECONNREFUSED|ENOENT/i.test(text)) {
            return 'Docker Engine is unreachable. Verify the Docker daemon is running.';
        }
        return 'Platform initialization failed.';
    }

    if (stage === 'CLONE') {
        if (/timed out|ETIMEDOUT/i.test(text)) {
            return 'Git clone timed out. Verify repository accessibility and size.';
        }
        if (/Repository not found|does not appear to be a git repository/i.test(text)) {
            return 'Repository not found or inaccessible. Verify the Git URL and repository visibility.';
        }
        if (/Remote branch .* not found|couldn't find remote ref/i.test(text)) {
            return 'The specified Git branch was not found in the remote repository.';
        }
        if (/Authentication failed|could not read Username|terminal prompts disabled/i.test(text)) {
            return 'Git authentication failed. Private repositories require valid credentials.';
        }
        if (/Could not resolve host|Failed to connect/i.test(text)) {
            return 'Network error while reaching the Git host.';
        }
        return 'Failed to clone repository. Verify the Git URL and branch name.';
    }

    if (stage === 'BUILD') {
        if (/Runtime not detected/i.test(text)) {
            return 'Runtime not detected. Supported runtimes: Node.js, Python, PHP, Rust, Java, Go. For other languages, add a Dockerfile to your repository.';
        }
        if (/deploy\.startCommand is required/i.test(text)) {
            return 'Start command is required when no Dockerfile is present in the repository.';
        }
        if (/timed out|ETIMEDOUT/i.test(text)) {
            return 'Docker image build timed out.';
        }
        if (/npm ERR!|npm error|ERESOLVE|ENOENT.*package\.json|pip.*error|composer.*error|cargo.*error/i.test(text)) {
            return 'Dependency installation failed. Verify your dependency manifest, lockfile, and build command.';
        }
        if (/pull access denied|manifest unknown|not found.*from/i.test(text)) {
            return 'Base Docker image could not be pulled. Verify your runtime version or Dockerfile.';
        }
        if (/COPY failed|not found in build context/i.test(text)) {
            return 'Build context error: a required file or root directory was not found.';
        }
        if (/killed|exit code 137|out of memory/i.test(text)) {
            return 'Build ran out of memory. Optimize your build command or increase the compute plan.';
        }
        return 'Docker image build failed. Verify your Dockerfile and build command.';
    }

    if (stage === 'STAGE') {
        if (/ENOENT|does not exist|not found|no such file or directory/i.test(text)) {
            return 'Static publish directory was not found. Verify your publishDirectory setting and build output.';
        }
        if (/invalid.*publish|invalid.*static|traversal|outside/i.test(text)) {
            return 'Invalid publishDirectory path. Use a relative directory inside the repository.';
        }
        if (/EACCES|EPERM|permission denied/i.test(text)) {
            return 'Permission denied while staging static assets. Verify STATIC_DIR ownership and permissions.';
        }
        return 'Failed to stage static assets. Verify your publishDirectory and build output.';
    }

    if (stage === 'DEPLOY') {
        if (/unmanaged host container/i.test(text)) {
            return 'Container name conflicts with an existing unmanaged container on the host.';
        }
        if (/port is already allocated|address already in use/i.test(text)) {
            return 'Host port conflict detected while starting the container.';
        }
        if (/No such network/i.test(text)) {
            return 'Configured Docker network is unavailable.';
        }
        return 'Failed to create or start the application container.';
    }

    if (stage === 'ROUTE') {
        return 'Failed to apply reverse proxy routing rules. Verify domain and Caddy configuration.';
    }

    if (stage === 'HEALTH') {
        if (/Cannot find module|MODULE_NOT_FOUND|ModuleNotFoundError|ImportError|ClassNotFoundException|NoClassDefFoundError/i.test(text)) {
            return 'Application crashed on startup: missing module or dependency.';
        }
        if (/EADDRINUSE|address already in use/i.test(text)) {
            return 'Application crashed on startup: internal port is already in use.';
        }
        if (/SyntaxError|ReferenceError|TypeError|NameError|ParseError|Fatal error|panic:/i.test(text)) {
            return 'Application crashed on startup due to a runtime error.';
        }
        return 'Container exited immediately after startup. Verify your start command and ensure the app listens on 0.0.0.0.';
    }

    return 'An unexpected error occurred during deployment.';
}

module.exports = { createBuildLogger, classifyError, sanitizeSecrets };