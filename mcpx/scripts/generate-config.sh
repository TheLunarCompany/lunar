#!/bin/sh

set -e

# Set default values for environment variables
VITE_MCPX_SERVER_URL="${VITE_MCPX_SERVER_URL:-}"
VITE_MCPX_SERVER_PORT="${VITE_MCPX_SERVER_PORT:-9000}"
VITE_WS_URL="${VITE_WS_URL:-}"
VITE_AUTH0_DOMAIN="${VITE_AUTH0_DOMAIN:-}"
VITE_AUTH0_CLIENT_ID="${VITE_AUTH0_CLIENT_ID:-}"
VITE_AUTH0_AUDIENCE="${VITE_AUTH0_AUDIENCE:-mcpx-webapp}"
VITE_ENABLE_LOGIN="${VITE_ENABLE_LOGIN:-false}"
VITE_OAUTH_CALLBACK_BASE_URL="${VITE_OAUTH_CALLBACK_BASE_URL:-}"
VITE_ENABLE_ENTERPRISE="${VITE_ENABLE_ENTERPRISE:-false}"
VITE_AUTH_BFF_URL="${VITE_AUTH_BFF_URL:-}"
VITE_ADMIN_WEBSERVER_URL="${VITE_ADMIN_WEBSERVER_URL:-}"
VITE_ENABLE_PERMISSIONS="${VITE_ENABLE_PERMISSIONS:-false}"
VITE_ADD_SERVER_CHECKBOX="${VITE_ADD_SERVER_CHECKBOX:-}"
VITE_ENABLE_CAPABILITIES_UI="${VITE_ENABLE_CAPABILITIES_UI:-false}"
VITE_UI_SIDEBAR_RESTRUCTURE="${VITE_UI_SIDEBAR_RESTRUCTURE:-false}"
VITE_SHOW_MCP_SERVERS="${VITE_SHOW_MCP_SERVERS:-false}"
VITE_IS_BOOMI="${VITE_IS_BOOMI:-false}"
VITE_ENABLE_PENDO="${VITE_ENABLE_PENDO:-false}"
# Unset means off. Set but empty is refused below, as the backend refuses it.
MULTI_TENANCY="${MULTI_TENANCY-false}"
MULTI_TENANCY_HOST_TEMPLATES="${MULTI_TENANCY_HOST_TEMPLATES:-}"

# Multi-tenant install: the UI works out the router, auth and webserver
# addresses from its own page address, using these templates. Example: the
# page at mcpx-ui-mt2.lunar.dev is tenant mt2, so the router is at
# mcpx-mt2.lunar.dev. The templates go into config.json as a JSON object,
# not a string, so they are checked here: a bad value stops the container
# instead of writing a config.json the browser cannot read.
#
# MULTI_TENANCY takes the same words as the backend services (zod
# z.stringbool(), any case): one env value turns the whole install on or off.
# config.json always gets "true" or "false", which is what the browser reads.
case "$(printf '%s' "$MULTI_TENANCY" | tr '[:upper:]' '[:lower:]')" in
  true | 1 | yes | on | y | enabled)
    MULTI_TENANCY="true"
    if [ -z "$MULTI_TENANCY_HOST_TEMPLATES" ]; then
      echo "MULTI_TENANCY is on but MULTI_TENANCY_HOST_TEMPLATES is not set" >&2
      exit 1
    fi
    if ! node -e 'JSON.parse(process.argv[1])' "$MULTI_TENANCY_HOST_TEMPLATES" 2>/dev/null; then
      echo "MULTI_TENANCY_HOST_TEMPLATES is not valid JSON" >&2
      exit 1
    fi
    HOST_TEMPLATES_JSON="$MULTI_TENANCY_HOST_TEMPLATES"
    ;;
  false | 0 | no | off | n | disabled)
    MULTI_TENANCY="false"
    HOST_TEMPLATES_JSON="null"
    ;;
  *)
    echo "MULTI_TENANCY must be true or false, got \"$MULTI_TENANCY\"" >&2
    exit 1
    ;;
esac

echo "Generating config.json from environment variables..."

# Create config.json
CONFIG_FILE="${HOME}/packages/ui/config.json"
mkdir -p "$(dirname "$CONFIG_FILE")"

cat > "$CONFIG_FILE" << EOF
{
  "VITE_MCPX_SERVER_URL": "${VITE_MCPX_SERVER_URL}",
  "VITE_MCPX_SERVER_PORT": "${VITE_MCPX_SERVER_PORT}",
  "VITE_WS_URL": "${VITE_WS_URL}",
  "VITE_AUTH0_DOMAIN": "${VITE_AUTH0_DOMAIN}",
  "VITE_AUTH0_CLIENT_ID": "${VITE_AUTH0_CLIENT_ID}",
  "VITE_AUTH0_AUDIENCE": "${VITE_AUTH0_AUDIENCE}",
  "VITE_ENABLE_LOGIN": "${VITE_ENABLE_LOGIN}",
  "VITE_OAUTH_CALLBACK_BASE_URL": "${VITE_OAUTH_CALLBACK_BASE_URL}",
  "VITE_ENABLE_ENTERPRISE": "${VITE_ENABLE_ENTERPRISE}",
  "VITE_AUTH_BFF_URL": "${VITE_AUTH_BFF_URL}",
  "VITE_ADMIN_WEBSERVER_URL": "${VITE_ADMIN_WEBSERVER_URL}",
  "VITE_ENABLE_PERMISSIONS": "${VITE_ENABLE_PERMISSIONS}",
  "VITE_ADD_SERVER_CHECKBOX": "${VITE_ADD_SERVER_CHECKBOX}",
  "VITE_ENABLE_CAPABILITIES_UI": "${VITE_ENABLE_CAPABILITIES_UI}",
  "VITE_UI_SIDEBAR_RESTRUCTURE": "${VITE_UI_SIDEBAR_RESTRUCTURE}",
  "VITE_SHOW_MCP_SERVERS": "${VITE_SHOW_MCP_SERVERS}",
  "VITE_IS_BOOMI": "${VITE_IS_BOOMI}",
  "VITE_ENABLE_PENDO": "${VITE_ENABLE_PENDO}",
  "MULTI_TENANCY": "${MULTI_TENANCY}",
  "MULTI_TENANCY_HOST_TEMPLATES": ${HOST_TEMPLATES_JSON}
}
EOF

echo "Config.json created successfully"
