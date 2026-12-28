import type { MaintenanceSettings, SpindownDisk } from '@shared/types'
import { useSpindownStatus } from '../../hooks/queries'
import { formatRelativeTime } from '../../lib/utils'
import * as m from '../../paraglide/messages'
import { getLocale } from '../../paraglide/runtime'
import { Input } from '../ui/input'
import { Label } from '../ui/label'
import { fieldClass, hintClass } from './SectionCard'

// Only a display: disks another tool spins down (hd-idle on the host) are shown asleep after a
// while without reads or writes, from the same I/O counters the spindown watches
export function PowerDisplayFields({
  settings,
  active,
  onChange,
}: {
  settings: MaintenanceSettings['powerDisplay']
  active: boolean // Saved as enabled, the watch is running
  onChange: (changes: Partial<MaintenanceSettings['powerDisplay']>) => void
}) {
  const { data: status } = useSpindownStatus(active)

  return (
    <>
      <div className={fieldClass}>
        <Label htmlFor="power-display-idle">
          {m.automation_power_display_idle()}
        </Label>
        <div className="flex items-center gap-2">
          <Input
            id="power-display-idle"
            type="number"
            min={30}
            max={86400}
            value={settings.idleSeconds}
            onChange={(e) =>
              onChange({ idleSeconds: Number(e.target.value) || 0 })
            }
            className="w-28 bg-background"
          />
          <span className="text-sm text-muted-foreground">
            {m.automation_power_display_seconds()}
          </span>
        </div>
        <p className={hintClass}>{m.automation_power_display_hint()}</p>
      </div>

      {active && status && status.disks.length > 0 && (
        <div className={fieldClass}>
          <span className="text-sm font-medium">
            {m.automation_spindown_disks()}
          </span>
          <div className="divide-y rounded-lg border bg-background">
            {status.disks.map((disk) => (
              <PowerDisplayRow
                key={`${disk.configPath}|${disk.disk}`}
                disk={disk}
              />
            ))}
          </div>
        </div>
      )}
      {active && status && status.disks.length === 0 && (
        <p className={hintClass}>{m.automation_power_display_no_disks()}</p>
      )}
    </>
  )
}

function PowerDisplayRow({ disk }: { disk: SpindownDisk }) {
  const locale = getLocale()
  const asleep = disk.spunDownAt ?? disk.assumedAsleepAt
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-sm">
      <span
        className={`size-2 shrink-0 rounded-full ${asleep ? 'border-2 border-gray-400' : 'ui-led bg-green-500'}`}
      />
      <span className="font-medium">{disk.disk}</span>
      <span className="font-mono text-xs text-muted-foreground">
        {disk.device}
      </span>
      <span className="ml-auto text-xs text-muted-foreground">
        {asleep
          ? m.automation_power_display_asleep({
              time: formatRelativeTime(asleep, locale),
            })
          : m.automation_spindown_active({
              time: formatRelativeTime(disk.lastActivity, locale),
            })}
      </span>
    </div>
  )
}
