const {
    SERVICE_NAME_REGEX,
    CUSTOM_DOMAIN_REGEX,
    PROJECT_DRAFT_ID_REGEX,
    isPrivateOrLocalHostname,
    validateHealthCheckPath,
    validateRepoUrl,
    validateCustomDomain
} = require('./validate/networkValidators');
const {
    validateServicePayload,
    validateServicePatchPayload,
    validateServiceNameParam
} = require('./validate/serviceValidators');

module.exports = {
    validateServicePayload,
    validateServicePatchPayload,
    validateServiceNameParam,
    validateHealthCheckPath,
    isPrivateOrLocalHostname,
    validateRepoUrl,
    validateCustomDomain,
    SERVICE_NAME_REGEX,
    CUSTOM_DOMAIN_REGEX,
    PROJECT_DRAFT_ID_REGEX
};