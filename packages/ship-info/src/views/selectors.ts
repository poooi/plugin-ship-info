import { APIShip } from 'kcsapi/api_port/port/response'
import { get, keyBy, map, mapValues, memoize, size } from 'lodash'
import { createSelector } from 'reselect'
import i18next from 'views/env-parts/i18next'
import { z } from 'zod'

import {
  configSelector,
  constSelector,
  fcdSelector,
  fleetInExpeditionSelectorFactory,
  fleetShipsIdSelectorFactory,
  IConstState,
  inRepairShipsIdSelector,
  IState,
  shipDataSelectorFactory,
  shipEquipDataSelectorFactory,
  shipsSelector,
  stateSelector,
} from 'views/utils/selectors'

import { APISlotItem } from 'kcsapi/api_get_member/require_info/response'
import { shipFleetIdMapSelector } from '@poi-plugins/shared/fleet'
import { readStoredLevelRange } from './level-filter'
import { intToBoolArray } from './utils'

// Zod schemas for filter validation
const yesNoFilterSchema = z.array(z.boolean()).length(2)
// [yes (normal), yes (circular), no]
const remodelFilterSchema = z.array(z.boolean()).length(3)
const radioFilterSchema = z.number().int().min(0)
const sallyAreaSchema = z.array(z.boolean())
const shipTypesSchema = z.number().int().min(0)

// Column configuration schemas - TanStack Table format
const columnOrderSchema = z.array(z.string())
const columnVisibilitySchema = z.record(z.string(), z.boolean())
const columnPinningSchema = z.object({
  left: z.array(z.string()).optional(),
  right: z.array(z.string()).optional(),
})

const __ = i18next.getFixedT(null, ['poi-plugin-ship-info', 'resources'])

// Selector factories for reusable filter logic
const createYesNoFilterSelector = (configKey: string) =>
  createSelector([configSelector], (config) => {
    const rawValue = get(config, `plugin.ShipInfo.${configKey}`, [true, true])
    const result = yesNoFilterSchema.safeParse(rawValue)
    return result.success ? result.data : [true, true]
  })

const createRadioFilterSelector = (configKey: string, defaultValue = 0) =>
  createSelector([configSelector], (config) => {
    const rawValue = get(config, `plugin.ShipInfo.${configKey}`, defaultValue)
    const result = radioFilterSchema.safeParse(rawValue)
    return result.success ? result.data : defaultValue
  })

// Individual filter selectors using factories
export const lockedFilterSelector = createYesNoFilterSelector('locked')
export const expeditionFilterSelector = createYesNoFilterSelector('expedition')
export const inFleetFilterSelector = createYesNoFilterSelector('inFleet')
export const sparkleFilterSelector = createYesNoFilterSelector('sparkle')
export const exSlotFilterSelector = createYesNoFilterSelector('exSlot')
export const modernizationFilterSelector =
  createYesNoFilterSelector('modernization')

const DEFAULT_REMODEL_FILTER = [true, true, true]

// The remodel filter has 3 states: [yes (normal), yes (circular), no].
// A legacy [yes, no] value is migrated by applying yes to both remodelable states.
export const parseRemodelFilter = (rawValue: unknown): boolean[] => {
  const result = remodelFilterSchema.safeParse(rawValue)
  if (result.success) return result.data
  const legacy = yesNoFilterSchema.safeParse(rawValue)
  if (legacy.success) {
    const [yes, no] = legacy.data
    return [yes, yes, no]
  }
  return DEFAULT_REMODEL_FILTER
}

export const remodelFilterSelector = createSelector([configSelector], (config) =>
  parseRemodelFilter(get(config, 'plugin.ShipInfo.remodel')),
)

type AfterShipMap = Record<string, { api_aftershipid?: string } | undefined>

/** Master ship ids whose remodel route eventually returns to the ship itself. */
export const getCircularRemodelShipIds = ($ships: AfterShipMap): Set<number> => {
  const circular = new Set<number>()
  Object.keys($ships).forEach((key) => {
    const shipId = Number(key)
    const visited = new Set<number>([shipId])
    let next = +($ships[shipId]?.api_aftershipid || 0)
    while (next > 0 && !visited.has(next)) {
      visited.add(next)
      next = +($ships[next]?.api_aftershipid || 0)
    }
    if (next === shipId) circular.add(shipId)
  })
  return circular
}

export const circularRemodelShipIdsSelector = createSelector(
  [constSelector],
  (constState: IConstState): Set<number> =>
    getCircularRemodelShipIds(
      ((constState as { $ships?: AfterShipMap }).$ships ?? {}) as AfterShipMap,
    ),
)

export enum RemodelState {
  Normal = 0,
  Circular = 1,
  None = 2,
}

export const getRemodelState = (
  masterId: number,
  after: number,
  circularIds: Set<number>,
): RemodelState => {
  if (after === 0) return RemodelState.None
  return circularIds.has(masterId) ? RemodelState.Circular : RemodelState.Normal
}

export const handleRemodelFilter = (
  state: RemodelState,
  remodelFilter: boolean[],
) => Boolean(remodelFilter[state])

export const rawValueFilterSelector = createRadioFilterSelector('rawValue')

export const sallyAreaFilterSelector = createSelector(
  [configSelector, fcdSelector],
  (config, { shiptag = {} }) => {
    const defaultChecked = Array((shiptag.mapname || []).length + 1).fill(true)
    const rawValue = get(
      config,
      'plugin.ShipInfo.sallyAreaChecked',
      defaultChecked,
    )
    const result = sallyAreaSchema.safeParse(rawValue)
    return result.success ? result.data : defaultChecked
  },
)

export const shipTypesFilterSelector = createSelector(
  [configSelector],
  (config) => {
    const rawValue = get(config, 'plugin.ShipInfo.shipTypes', 0)
    const result = shipTypesSchema.safeParse(rawValue)
    return result.success ? result.data : 0
  },
)

// Derived view values for the filter sidebar. They are module-level selectors so
// the same inputs return the same object (no fresh object per render), while
// still recomputing from the narrow inputs they actually read: the master ship
// types or the tag source, the filter config and the current language.
export const shipTypeFilterViewSelector = createSelector(
  [constSelector, shipTypesFilterSelector],
  (constState, shipTypesValue) => {
    const $shipTypes = constState?.$shipTypes ?? {}
    const defaultChecked: boolean[] = new Array(size($shipTypes)).fill(true)
    const shipChecked = intToBoolArray(shipTypesValue)
    const checked =
      defaultChecked.length === shipChecked.length
        ? shipChecked
        : defaultChecked
    const checkedAll = checked.reduce((a, b) => a && b, true)
    return { $shipTypes, checked, checkedAll }
  },
)

// The current language is passed as an extra selector argument (rather than read
// as a module selector) so the caller's render re-runs the memoized selector with
// the new language even when the Redux state identity is unchanged.
export const sallyAreaFilterViewSelector = createSelector(
  [
    fcdSelector,
    configSelector,
    (_state: IState, language: string) => language,
    sallyAreaFilterSelector,
  ],
  (fcdState, config, language, sallyAreaChecked) => {
    const shiptag = fcdState?.shiptag ?? {}
    const isFleetName = get(config, 'plugin.ShipInfo.displayFleetName', false)
    const names: string[] = isFleetName
      ? get(shiptag, ['fleetname', language], [])
      : shiptag.mapname ?? []
    const defaultChecked: boolean[] = new Array(names.length + 1).fill(true)
    const checked =
      names.length + 1 === sallyAreaChecked.length
        ? sallyAreaChecked
        : defaultChecked
    const checkedAll = checked.reduce((a, b) => a && b, true)
    return {
      checked,
      checkedAll,
      color: shiptag.color ?? [],
      mapname: names,
    }
  },
)

export const graphSelector = createSelector([constSelector], (constState) =>
  keyBy(constState.$shipgraph, 'api_id'),
)

export const shipInfoConfigSelector = createSelector(
  [configSelector, fcdSelector],
  (config, { shiptag = {} }) => {
    // Helper function to validate yes/no filters
    const validateYesNo = (key: string) => {
      const rawValue = get(config, `plugin.ShipInfo.${key}`, [true, true])
      const result = yesNoFilterSchema.safeParse(rawValue)
      return result.success ? result.data : [true, true]
    }

    // Helper function to validate radio filters
    const validateRadio = (key: string, defaultValue = 0) => {
      const rawValue = get(config, `plugin.ShipInfo.${key}`, defaultValue)
      const result = radioFilterSchema.safeParse(rawValue)
      return result.success ? result.data : defaultValue
    }

    // Validate sally area checked
    const defaultSallyAreaChecked = Array(
      (shiptag.mapname || []).length + 1,
    ).fill(true)
    const rawSallyArea = get(
      config,
      'plugin.ShipInfo.sallyAreaChecked',
      defaultSallyAreaChecked,
    )
    const sallyAreaResult = sallyAreaSchema.safeParse(rawSallyArea)
    const sallyAreaChecked = sallyAreaResult.success
      ? sallyAreaResult.data
      : defaultSallyAreaChecked

    return {
      // New yes/no filters (array-based)
      locked: validateYesNo('locked'),
      expedition: validateYesNo('expedition'),
      inFleet: validateYesNo('inFleet'),
      sparkle: validateYesNo('sparkle'),
      exSlot: validateYesNo('exSlot'),
      tankLandingCraft: validateYesNo('tankLandingCraft'),
      amphibiousTank: validateYesNo('amphibiousTank'),
      daihatsu: validateYesNo('daihatsu'),
      transportDrum: validateYesNo('transportDrum'),
      midgetSub: validateYesNo('midgetSub'),
      seaplaneFighter: validateYesNo('seaplaneFighter'),
      fleetCommand: validateYesNo('fleetCommand'),
      modernization: validateYesNo('modernization'),
      remodel: parseRemodelFilter(get(config, 'plugin.ShipInfo.remodel')),

      rawValue: validateRadio('rawValue'),

      // Other settings
      sallyAreaChecked,
      sortName: get(config, 'plugin.ShipInfo.sortName', 'lv'),
      sortOrder: validateRadio('sortOrder'),
    }
  },
)

interface IDictionary<T> {
  [index: string]: T
}

export const rawValueConfigSelector = createSelector(
  [configSelector],
  (config) => get(config, 'plugin.ShipInfo.rawValue', false),
)

// Returns raw data references instead of computed IShip object for better performance
export const shipTableDataSelectorFactory = memoize((shipId) =>
  createSelector(
    [
      shipDataSelectorFactory(shipId),
      shipEquipDataSelectorFactory(shipId),
      constSelector,
      shipFleetIdMapSelector,
      rawValueConfigSelector,
      inRepairShipsIdSelector,
    ],
    (
      [ship, $ship] = [] as any,
      equips: IDictionary<APISlotItem>,
      constState: IConstState,
      fleetIdMap,
      rawValue,
      repairs = [],
    ) => ({
      ship,
      $ship,
      equips,
      $shipTypes: constState.$shipTypes ?? {},
      constState,
      fleetIdMap,
      rawValue,
      repairs,
    }),
  ),
)

export const shipTypesSelecor = createSelector(
  [
    (state) => get(state, 'const.$shipTypes', {}),
    (state) => get((state as IState).config, 'plugin.ShipInfo.shipTypes'),
  ],
  ($shipTypes, rawShipTypeChecked) => {
    // Validate ship type value
    const validationResult = shipTypesSchema.safeParse(rawShipTypeChecked)
    const shipTypeChecked = validationResult.success ? validationResult.data : 0

    const checked = intToBoolArray(shipTypeChecked)
    if (checked.length !== Object.keys($shipTypes).length) {
      return Object.keys($shipTypes).map((s) => +s)
    }
    return checked.reduce(
      (types: number[], check: boolean, index: number) =>
        check && index + 1 in $shipTypes ? types.concat([index + 1]) : types,
      [],
    )
  },
)

const fleetShipsInExpeditionSelectorFactory = memoize((fleetId) =>
  createSelector(
    [
      fleetInExpeditionSelectorFactory(fleetId),
      fleetShipsIdSelectorFactory(fleetId),
    ],
    (inExpedition: boolean, id: number[]) => (inExpedition ? id : []),
  ),
)

export const expeditionShipsSelector = createSelector(
  [
    (state) => fleetShipsInExpeditionSelectorFactory(0)(state),
    (state) => fleetShipsInExpeditionSelectorFactory(1)(state),
    (state) => fleetShipsInExpeditionSelectorFactory(2)(state),
    (state) => fleetShipsInExpeditionSelectorFactory(3)(state),
  ],
  (...ids) => ([] as number[]).concat(...ids),
)

export const allShipRowsSelector = createSelector(
  [shipsSelector, stateSelector],
  (ships, state) =>
    map(ships, (ship: APIShip) =>
      shipTableDataSelectorFactory(ship.api_id)(state),
    ),
)

export const allShipRowsMapSelector = createSelector(
  [shipsSelector, stateSelector],
  (ships, state) =>
    mapValues(ships, (ship: APIShip) =>
      shipTableDataSelectorFactory(ship.api_id)(state),
    ),
)

export const levelCeilingSelector = createSelector([shipsSelector], (ships) => {
  let highestLevel = 0
  for (const ship of Object.values(ships ?? {})) {
    const level = Number((ship as APIShip | undefined)?.api_lv)
    if (Number.isFinite(level) && level > highestLevel) highestLevel = level
  }
  return Math.ceil(highestLevel / 5) * 5
})

export const levelRangeFilterDetailsSelector = createSelector(
  [configSelector, levelCeilingSelector],
  (config, ceiling) => {
    const { minLevel, maxLevel } = readStoredLevelRange(config)
    return {
      ceiling,
      explicitMax: maxLevel !== undefined,
      maxLevel: maxLevel ?? ceiling,
      minLevel,
    }
  },
)

export const levelRangeFilterSelector = createSelector(
  [levelRangeFilterDetailsSelector],
  ({ minLevel, maxLevel }) => [minLevel, maxLevel] as [number, number],
)

// Default column order and visibility (TanStack Table format)
const defaultColumnOrder = [
  'rowIndex', // Row index column (not configurable)
  'id',
  'name',
  'type',
  'soku',
  'lv',
  'cond',
  'hp',
  'karyoku',
  'raisou',
  'taiku',
  'soukou',
  'lucky',
  'kaihi',
  'taisen',
  'sakuteki',
  'repairtime',
  'equipment',
  'lock',
]

const defaultColumnVisibility: Record<string, boolean> = {}

const defaultColumnPinning = {
  left: ['rowIndex'], // Row index is always pinned to left
  right: [],
}

export const columnOrderSelector = createSelector(
  [configSelector],
  (config) => {
    const rawValue = get(
      config,
      'plugin.ShipInfo.columnOrder',
      defaultColumnOrder,
    )
    const result = columnOrderSchema.safeParse(rawValue)
    return result.success ? result.data : defaultColumnOrder
  },
)

export const columnVisibilitySelector = createSelector(
  [configSelector],
  (config) => {
    const rawValue = get(
      config,
      'plugin.ShipInfo.columnVisibility',
      defaultColumnVisibility,
    )
    const result = columnVisibilitySchema.safeParse(rawValue)
    return result.success ? result.data : defaultColumnVisibility
  },
)

export const columnPinningSelector = createSelector(
  [configSelector],
  (config) => {
    const rawValue = get(
      config,
      'plugin.ShipInfo.columnPinning',
      defaultColumnPinning,
    )
    const result = columnPinningSchema.safeParse(rawValue)
    // Always ensure rowIndex is pinned to left
    const pinning = result.success ? result.data : defaultColumnPinning
    const leftPins = pinning.left || []
    if (!leftPins.includes('rowIndex')) {
      return {
        ...pinning,
        left: ['rowIndex', ...leftPins],
      }
    }
    return pinning
  },
)

export const shipInfoFiltersSelector = createSelector(
  [levelRangeFilterDetailsSelector],
  ({ minLevel, maxLevel }) => ({
    minLevel,
    maxLevel,
  }),
)

export const sallyAreaSelectorFactory = memoize((area) =>
  createSelector([fcdSelector], (fcd) => ({
    color: get(fcd, `shiptag.color.${area - 1}`, ''),
    mapname: get(
      fcd,
      `shiptag.mapname.${area - 1}`,
      __('unknown_area', { area }),
    ),
  })),
)
