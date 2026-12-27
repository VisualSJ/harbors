import { ServerIcon } from '../../design-system/index.js'
import type { SettingSection, ShellChromeWidget } from '../../plugin-api/index.js'
import {
  ConnectionTopbarStatusWidget
} from './ChromeWidgets.js'
import { ConnectionSettingsPage, StartupPage } from './ConnectionSettingsPage.js'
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
        { id: 'phone', tab: 'access' },
        { id: 'nodes', tab: 'nodes' },
        { id: 'devices', tab: 'access' }
      ],
      navigation: {
        group: { label: 'prefs.general', order: 10 },
        order: 40,
        icon: ServerIcon,
        tabs: [
          { tab: 'nodes', label: 'prefs.connectionNodes' },
          { tab: 'access', label: 'prefs.connectionAccess' }
        ]
      },
      keywords:
        '设备 连接 主机 节点 手机 局域网 配对 授权 浏览器 Hub E2EE SAS connection device host node phone LAN browser',
      Page: ConnectionSettingsPage
    },
    {
      id: 'autostart',
      group: 'service',
      target: 'host',
      label: 'hub.startup',
      offline: true,
      keywords: '自启 开机 登录 autostart daemon',
      navigation: { group: { label: 'prefs.general', order: 10 }, order: 35, icon: ServerIcon },
      Page: StartupPage
    }
  ] satisfies SettingSection[],
  chromeWidgets: [
    {
      id: 'connection.status',
      order: 30,
      purpose: 'connection',
      render: (ctx) => <ConnectionTopbarStatusWidget openSettings={ctx.openSettings} />
    }
  ] satisfies ShellChromeWidget[]
} as const
