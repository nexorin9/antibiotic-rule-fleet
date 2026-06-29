# antibiotic-rule-fleet-agent · systemd 单元部署说明

## 安装步骤

```bash
# 1) 创建系统用户与目录
sudo useradd --system --shell /usr/sbin/nologin --home /var/lib/arf-agent arf-agent
sudo mkdir -p /etc/arf-agent /var/lib/arf-agent/cache /var/lib/arf-agent/queue /var/log/arf-agent
sudo chown -R arf-agent:arf-agent /var/lib/arf-agent /var/log/arf-agent
sudo chmod 750 /var/lib/arf-agent /var/log/arf-agent

# 2) 部署代码
sudo mkdir -p /opt/antibiotic-rule-fleet
sudo cp -r /path/to/antibiotic-rule-fleet/apps/agent /opt/antibiotic-rule-fleet/apps/
sudo chown -R arf-agent:arf-agent /opt/antibiotic-rule-fleet

# 3) 部署环境配置（含医院 ID / 中心地址）
sudo tee /etc/arf-agent/arf-agent.env > /dev/null <<EOF
ARF_HOSPITAL_ID=<EXAMPLE_HOSPITAL_ID>
ARF_CENTER_HOST=center.local
ARF_CENTER_PORT=1883
EOF
sudo chmod 640 /etc/arf-agent/arf-agent.env
sudo chown root:arf-agent /etc/arf-agent/arf-agent.env

# 4) 安装 systemd 单元
sudo cp antibiotic-rule-fleet-agent.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable antibiotic-rule-fleet-agent.service
sudo systemctl start antibiotic-rule-fleet-agent.service
```

## 关键参数

- **Restart=always + RestartSec=5s**：进程崩溃后 systemd 自动拉起（守护进程崩溃 → 5 秒后重启）
- **Type=simple**：常驻进程，配合 watchdog 自检
- **Watchdog 间隔 60s**：与 systemd 默认 watchdog 心跳对齐
- **KillSignal=SIGTERM**：触发 `AgentDaemon._install_signal_handlers` 优雅关闭
- **TimeoutStopSec=30**：给 flush 离线队列留足时间

## 运维命令

```bash
# 查看状态
sudo systemctl status antibiotic-rule-fleet-agent.service

# 优雅停止
sudo systemctl stop antibiotic-rule-fleet-agent.service

# 查看日志
sudo journalctl -u antibiotic-rule-fleet-agent.service -f

# 重启（用于规则升级）
sudo systemctl restart antibiotic-rule-fleet-agent.service

# 仅启动自检（不进入守护）
sudo -u arf-agent /usr/bin/python3 -m antibiotic_rule_fleet_agent \
    --self-check --json --cache-dir /var/lib/arf-agent/cache \
    --queue-dir /var/lib/arf-agent/queue
```

## supervisor 替代方案

若部署在不支持 systemd 的环境（如某些 Docker 镜像 / 容器），可用 supervisor：

```ini
[program:antibiotic-rule-fleet-agent]
command=/usr/bin/python3 -m antibiotic_rule_fleet_agent
    --hospital-id <EXAMPLE_HOSPITAL_ID>
    --cache-dir /var/lib/arf-agent/cache
    --queue-dir /var/lib/arf-agent/queue
    --interval-s 60
directory=/opt/antibiotic-rule-fleet/apps/agent
user=arf-agent
autostart=true
autorestart=true
startsecs=5
startretries=10
stopsignal=TERM
stopwaitsecs=30
stdout_logfile=/var/log/arf-agent/agent.log
stderr_logfile=/var/log/arf-agent/agent.err.log
```

## 反拟真纪律

所有示例 hospital_id / center_host 均为占位符（`<EXAMPLE_HOSPITAL_ID>` /
`center.local`）。生产部署必须由部署侧注入实际值，**禁止**在单元文件
或环境变量模板中固化真实医院编码。