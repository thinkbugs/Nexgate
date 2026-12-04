PATH=/www/server/nodejs/v24.14.0/bin:/bin:/sbin:/usr/bin:/usr/sbin:/usr/local/bin:/usr/local/sbin:~/bin
export PATH

export FRPS_BIN=/usr/local/bin/frps
export FRPS_CONFIG=/etc/frp/frps.toml
export NODE_PROJECT_NAME="frps_agent"
cd /www/wwwroot/frps-agent
nohup /www/server/nodejs/v24.14.0/bin/node /www/wwwroot/frps-agent/agent.js  &>> /www/wwwlogs/nodejs/frps_agent.log &
echo $! > /www/server/nodejs/vhost/pids/frps_agent.pid
