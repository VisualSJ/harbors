import { ServerIcon } from '../../design-system/index.js'
import type { SettingSection, ShellChromeWidget } from '../../plugin-api/index.js'
import {
  ConnectionRailStatusWidget,
  ConnectionTopbarPhoneWidget,
  ConnectionTopbarStatusWidget
} from './ChromeWidgets.js'
import { ConnectionSettingsPage } from './ConnectionSettingsPage.js'
import './lan.css'
import './nodes.css'

export const connectionPlugin = {
  id: 'harbor.connection',
  label: 'prefs.devices' as const,
  required: true,
  panels: [],
  settings: [
    {
      id: 'connection',
      group: 'service',
      target: 'host',
      label: 'prefs.devices',
      offline: true,
      aliases: [
        { id: 'autostart', tab: 'access' },
        { id: 'phone', tab: 'access' },
        { id: 'nodes', tab: 'nodes' },
        { id: 'devices', tab: 'devices' }
      ],
      navigation: {
        group: { label: 'prefs.general', order: 10 },
        order: 40,
        icon: ServerIcon,
        tabs: [
          { tab: 'access', label: 'prefs.connectionAccess' },
          { tab: 'nodes', label: 'prefs.connectionNodes' },
          { tab: 'devices', label: 'prefs.connectionDevices' }
        ]
      },
      keywords:
        '设备 连接 主机 节点 手机 局域网 配对 自启 开机 授权 浏览器 Hub E2EE SAS autostart connection device host node phone LAN browser',
      Page: ConnectionSettingsPage
    }
  ] satisfies SettingSection[],
  chromeWidgets: [
    {
      id: 'connection.phone',
      order: 15,
      purpose: 'global',
      render: (ctx) => <ConnectionTopbarPhoneWidget openSettings={ctx.openSettings} />
    },
    {
      id: 'connection.status',
      order: 30,
      purpose: 'connection',
      render: (ctx) => <ConnectionTopbarStatusWidget openSettings={ctx.openSettings} />
    },
    {
      id: 'connection.rail-status',
      order: 20,
      purpose: 'global',
      render: (ctx) => (
        <ConnectionRailStatusWidget
          compact={ctx.compact}
          connectionKey={ctx.connectionKey}
          openSettings={ctx.openSettings}
        />
      )
    }
  ] satisfies ShellChromeWidget[]
} as const
