import { get as lodashGet } from 'lodash'
import { rgba } from 'polished'
import React, {
  useMemo,
  useRef,
  useCallback,
  useEffect,
  useLayoutEffect,
  useState,
} from 'react'
import { connect } from 'react-redux'
import styled, { css } from 'styled-components'
import {
  useTable,
  ColumnDef,
  ColumnSizingState,
  flexRender,
  SortingState,
  FilterFn,
} from '@tanstack/react-table'
import { useVirtualizer } from '@tanstack/react-virtual'
import { atom, useAtom, useAtomValue, useSetAtom } from 'jotai'
import { useTranslation } from 'react-i18next'

import { WindowEnv } from 'views/components/etc/window-env'

import { IShipRawData } from '../types'
import {
  allShipRowsSelector,
  shipInfoConfigSelector,
  shipInfoFiltersSelector,
  shipTypesSelecor,
  expeditionShipsSelector,
  columnOrderSelector,
  columnVisibilitySelector,
  columnPinningSelector,
  circularRemodelShipIdsSelector,
  getRemodelState,
  handleRemodelFilter,
} from '../selectors'
import { poiSurface } from '@poi-plugins/shared/ui/styles'
import { columns as dataColumns, getColumnMeta, TableRow } from './columns-config'
import { distributeColumnWidths } from './layout'
import { shipInfoTableFeatures, ShipInfoTableFeatures } from './table-features'
import { TitleCell } from './title-cell'
import { specialEquipment } from '../special-equipment'
import { canEquipShipItem, canEquipType } from 'views/utils/equipability'
import { isShipCompleted } from '../utils'

const ROW_INDEX_WIDTH = 40

const ROW_HEIGHT = 35

const baseColumnWidths = new Map(
  dataColumns.map((column) => [
    column.id as string,
    getColumnMeta(column.id as string)?.width ?? 100,
  ]),
)

// Jotai atoms for active cell tracking
const activeRowAtom = atom(-1)
const activeColumnAtom = atom(-1)

// Atom to store filtered ship IDs from the table (for export to use)
export const filteredShipIdsAtom = atom<number[]>([])

// Global filter function that applies all filter criteria. There is no
// hand-rolled cache: TanStack memoizes the filtered row model, so this only
// re-runs when its inputs change. A module-level cache keyed by ship id went
// stale when the host changed a ship without touching the filter config.
const globalFilterFn: FilterFn<ShipInfoTableFeatures, TableRow> = (
  row,
  columnId,
  filterValue,
) => {
  const { shipData } = row.original
  const shipId = shipData.ship.api_id

  const { shipTypes, expeditionShips, config, filters, circularRemodelIds } =
    filterValue as {
      shipTypes: number[]
      expeditionShips: number[]
      config: any
      filters: any
      circularRemodelIds: Set<number>
    }

  const { ship, $ship, fleetIdMap, constState } = shipData
  const typeId = $ship.api_stype
  const lv = ship.api_lv
  const locked = ship.api_locked
  const fleetId = fleetIdMap[shipId]
  const after = parseInt($ship.api_aftershipid || '0', 10)
  const sallyArea = ship.api_sally_area || 0
  const exslot = ship.api_slot_ex
  const cond = ship.api_cond
  const isCompleted = isShipCompleted(ship, $ship)

  // Type filter
  if (!shipTypes.includes(typeId)) {
    return false
  }

  // Level range filter. Bounds are not swapped: a stored lower bound above the
  // current roster ceiling must keep matching no ships instead of matching the
  // highest owned ship.
  const { minLevel, maxLevel } = filters
  if (lv < minLevel || lv > maxLevel) {
    return false
  }

  // All yes/no filters - using shared filter logic from selectors
  const filtersToCheck = [
    { key: 'locked', value: locked === 1 },
    { key: 'expedition', value: expeditionShips.includes(shipId) },
    { key: 'modernization', value: isCompleted },
    { key: 'inFleet', value: fleetId > -1 },
    { key: 'sparkle', value: cond >= 50 },
    { key: 'exSlot', value: exslot !== 0 },
  ]

  const filterFailed = filtersToCheck.some(({ key, value }) => {
    const filterArray = config[key] || [true, true]
    const [yesChecked, noChecked] = filterArray

    // If both are checked, no filtering needed
    if (yesChecked && noChecked) return false

    // If both unchecked, filter out
    if (!yesChecked && !noChecked) return true

    // Check if value matches the filter
    if (yesChecked && !value) return true
    if (noChecked && value) return true

    return false
  })

  if (filterFailed) {
    return false
  }

  if (
    !handleRemodelFilter(
      getRemodelState($ship.api_id, after, circularRemodelIds),
      config.remodel || [true, true, true],
    )
  ) {
    return false
  }

  for (const option of specialEquipment) {
    const [yes, no] = config[option.configKey]
    if (yes && no) continue
    const capable = 'itemId' in option
      ? canEquipShipItem($ship.api_id, option.itemId, constState)
      : canEquipType($ship.api_id, option.typeId, constState)
    if (!(capable ? yes : no)) return false
  }

  // Sally area filter
  const { sallyAreaChecked } = config
  const sallyAreaArray = sallyAreaChecked || []
  const allChecked = sallyAreaArray.reduce(
    (all: boolean, checked: boolean) => all && checked,
    true,
  )
  if (
    !allChecked &&
    !(typeof sallyArea !== 'undefined' ? sallyAreaArray[sallyArea || 0] : true)
  ) {
    return false
  }

  return true
}

const TableWrapper = styled.div`
  flex: 1;
  margin: 0;
  padding: 0;
  overflow: auto;
  position: relative;

  /* Show scrollbars */
  &::-webkit-scrollbar {
    width: 12px;
    height: 12px;
  }

  &::-webkit-scrollbar-track {
    background: ${(props) => props.theme.DARK_GRAY5};
  }

  &::-webkit-scrollbar-thumb {
    background: ${(props) => props.theme.GRAY1};
    border-radius: 6px;

    &:hover {
      background: ${(props) => props.theme.GRAY3};
    }
  }

  /* Firefox scrollbar styling */
  scrollbar-width: auto;
  scrollbar-color: ${(props) => props.theme.GRAY1}
    ${(props) => props.theme.DARK_GRAY5};
`

const Spacer = styled.div`
  height: 35px;
`

const TableContainer = styled.div`
  display: inline-block;
  min-width: 100%;
`

const TableHeader = styled.div`
  display: flex;
  position: sticky;
  top: 0;
  z-index: 1;
  height: 35px;
  ${(props) =>
    poiSurface(
      props.theme.variant === 'light'
        ? props.theme.LIGHT_GRAY5
        : props.theme.DARK_GRAY3,
    )}
  color: ${(props) =>
    props.theme.variant === 'light'
      ? props.theme.DARK_GRAY1
      : props.theme.LIGHT_GRAY5};
`

const TableBody = styled.div`
  position: relative;
  /* No fallback colour: before the variable existed the body had no background
     of its own, and poi's window was opaque anyway. */
  ${poiSurface('transparent')}
`

const HeaderCell = styled.div<{
  width: number
  $isPinned?: 'start' | 'end' | false
  $offset?: number
  $sortTint?: 'ascending' | 'descending'
}>`
  width: ${(props) => props.width}px;
  flex-shrink: 0;
  height: 100%;
  display: flex;
  align-items: stretch;
  background-image: ${(props) =>
    props.$sortTint === 'ascending'
      ? `linear-gradient(to bottom, ${rgba(
          props.theme.GREEN3,
          0.95,
        )} 0, ${rgba(props.theme.GREEN3, 0.95)} 2px, ${rgba(
          props.theme.GREEN3,
          0.34,
        )} 2px, transparent 72%)`
      : props.$sortTint === 'descending'
        ? `linear-gradient(to top, ${rgba(
            props.theme.BLUE5,
            0.95,
          )} 0, ${rgba(props.theme.BLUE5, 0.95)} 2px, ${rgba(
            props.theme.BLUE5,
            0.34,
          )} 2px, transparent 72%)`
        : 'none'};

  ${(props) =>
    props.$isPinned &&
    css`
      position: sticky;
      ${props.$isPinned === 'start'
        ? `inset-inline-start: ${props.$offset || 0}px;`
        : ''}
      ${props.$isPinned === 'end'
        ? `inset-inline-end: ${props.$offset || 0}px;`
        : ''}
      ${poiSurface(
        props.theme.variant === 'light'
          ? props.theme.LIGHT_GRAY5
          : props.theme.DARK_GRAY3,
      )}
      z-index: 2;

      &::after {
        content: '';
        position: absolute;
        top: 0;
        bottom: 0;
        width: 1px;
        background: ${props.theme.GRAY1};
        ${props.$isPinned === 'start'
          ? 'inset-inline-end: 0;'
          : 'inset-inline-start: 0;'}
      }
    `}
`

const Row = styled.div<{ $isEven?: boolean }>`
  display: flex;
  position: absolute;
  width: 100%;
  background-color: ${(props) =>
    props.$isEven ? rgba(props.theme.BLUE5, 0.05) : 'transparent'};
`

interface ShipInfoTableAreaBaseProps {
  allShipsData: IShipRawData[]
  window: Window
  sortName: string
  sortOrder: number
  shipTypes: number[]
  expeditionShips: number[]
  filterConfig: any
  filterSettings: any
  circularRemodelIds: Set<number>
  columnOrder: string[]
  columnVisibility: Record<string, boolean>
  columnPinning: {
    left?: string[]
    right?: string[]
  }
}

// Styled wrapper for row index cells
const RowIndexCellWrapper = styled.div<{ $isHighlighted: boolean }>`
  width: 100%;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  background-color: ${(props) =>
    props.$isHighlighted ? 'rgba(138, 155, 168, 0.3)' : 'transparent'};
  cursor: default;
`

// Cell wrapper components that subscribe to Jotai atoms
const RowIndexCell: React.FC<{
  rowIndex: number
  onClickCell: (columnIndex: number, rowIndex: number) => void
  onContextMenu: () => void
}> = ({ rowIndex, onClickCell, onContextMenu }) => {
  const activeRow = useAtomValue(activeRowAtom)
  const isHighlighted = activeRow === rowIndex

  return (
    <RowIndexCellWrapper
      $isHighlighted={isHighlighted}
      onClick={() => onClickCell(0, rowIndex)}
      onContextMenu={onContextMenu}
    >
      {rowIndex + 1}
    </RowIndexCellWrapper>
  )
}

// Styled wrapper for cells with highlighting
const CellWrapperDiv = styled.div<{ $isHighlighted: boolean }>`
  width: 100%;
  height: 100%;
  display: flex;
  align-items: center;
  background-color: ${(props) =>
    props.$isHighlighted ? 'rgba(138, 155, 168, 0.3)' : 'transparent'};
`

// Wrapper component for cells with highlighting
const CellWrapper: React.FC<{
  columnIndex: number
  rowIndex: number
  onClickCell: (columnIndex: number, rowIndex: number) => void
  onContextMenu: () => void
  children: React.ReactNode
}> = ({ columnIndex, rowIndex, onClickCell, onContextMenu, children }) => {
  const activeRow = useAtomValue(activeRowAtom)
  const activeColumn = useAtomValue(activeColumnAtom)
  const isHighlighted = activeColumn === columnIndex || activeRow === rowIndex

  return (
    <CellWrapperDiv
      role="gridcell"
      tabIndex={0}
      $isHighlighted={isHighlighted}
      onClick={() => onClickCell(columnIndex, rowIndex)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          onClickCell(columnIndex, rowIndex)
        }
      }}
      onContextMenu={onContextMenu}
    >
      {children}
    </CellWrapperDiv>
  )
}

const ShipInfoTableAreaBase: React.FC<ShipInfoTableAreaBaseProps> = ({
  allShipsData,
  window: windowObj,
  sortName,
  sortOrder,
  shipTypes,
  expeditionShips,
  filterConfig,
  filterSettings,
  circularRemodelIds,
  columnOrder,
  columnVisibility,
  columnPinning,
}) => {
  const [activeRow, setActiveRow] = useAtom(activeRowAtom)
  const [activeColumn, setActiveColumn] = useAtom(activeColumnAtom)
  const tableContainerRef = useRef<HTMLDivElement>(null)
  const headerRefs = useRef<Record<string, HTMLDivElement | null>>({})
  const [columnSizing, setColumnSizing] = useState<ColumnSizingState>({})
  const { i18n } = useTranslation('poi-plugin-ship-info')

  const hasSpacer = process.platform === 'darwin' && !windowObj.isMain

  const saveSortRules = useCallback((name: string, order: number) => {
    window.config.set('plugin.ShipInfo.sortName', name)
    window.config.set('plugin.ShipInfo.sortOrder', order)
  }, [])

  const handleClickTitle = useCallback(
    (columnName: string) => {
      if (sortName !== columnName) {
        const order =
          columnName === 'id' || columnName === 'type' || columnName === 'name'
            ? 1
            : 0
        saveSortRules(columnName, order)
      } else {
        saveSortRules(sortName, (sortOrder + 1) % 2)
      }
    },
    [sortName, sortOrder, saveSortRules],
  )

  const onContextMenu = useCallback(() => {
    setActiveColumn(-1)
    setActiveRow(-1)
  }, [setActiveColumn, setActiveRow])

  const onClickCell = useCallback(
    (columnIndex: number, rowIndex: number) => {
      const off = activeColumn === columnIndex && activeRow === rowIndex
      setActiveColumn(off ? -1 : columnIndex)
      setActiveRow(off ? -1 : rowIndex)
    },
    [activeColumn, activeRow, setActiveColumn, setActiveRow],
  )

  // Build table data from all ships
  const data = useMemo<TableRow[]>(
    () =>
      allShipsData.map((shipData, index) => ({
        id: shipData.ship.api_id,
        shipData,
        index,
      })),
    [allShipsData],
  )

  // Global filter derived directly from the connected filter props.
  const globalFilterValue = useMemo(
    () => ({
      shipTypes,
      expeditionShips,
      config: filterConfig,
      filters: filterSettings,
      circularRemodelIds,
    }),
    [
      shipTypes,
      expeditionShips,
      filterConfig,
      filterSettings,
      circularRemodelIds,
    ],
  )

  // Define columns with row index column and highlighting wrappers
  const columns = useMemo<ColumnDef<ShipInfoTableFeatures, TableRow>[]>(() => {
    // Row index column
    const rowIndexColumn: ColumnDef<ShipInfoTableFeatures, TableRow> = {
      id: 'rowIndex',
      header: () => <div />,
      accessorFn: (row) => row.index,
      cell: ({ row }) => (
        <RowIndexCell
          rowIndex={row.index}
          onClickCell={onClickCell}
          onContextMenu={onContextMenu}
        />
      ),
      size: ROW_INDEX_WIDTH,
      enableSorting: false,
    }

    // Wrap data columns with title headers and highlighting
    const wrappedColumns = dataColumns.map((col, index) => {
      const columnId = col.id as string
      const meta = getColumnMeta(columnId)
      const originalCell = col.cell

      return {
        ...col,
        header: () => (
          <TitleCell
            title={meta?.title || ''}
            sortable={meta?.sortable !== false}
            centerAlign={meta?.center || false}
            sorting={sortName === columnId}
            up={Boolean(sortOrder)}
            onClick={() =>
              meta?.sortable !== false && handleClickTitle(columnId)
            }
          />
        ),
        cell: (props: any) => (
          <CellWrapper
            columnIndex={index + 1}
            rowIndex={props.row.index}
            onClickCell={onClickCell}
            onContextMenu={onContextMenu}
          >
            {typeof originalCell === 'function' ? originalCell(props) : null}
          </CellWrapper>
        ),
        size: meta?.width || 100,
      }
    })

    return [rowIndexColumn, ...wrappedColumns] as ColumnDef<
      ShipInfoTableFeatures,
      TableRow
    >[]
  }, [sortName, sortOrder, handleClickTitle, onClickCell, onContextMenu])

  // Sorting is controlled by the persisted config; header clicks write it back
  // through saveSortRules, so no local mirror state is needed.
  const sorting = useMemo<SortingState>(
    () => [{ id: sortName, desc: sortOrder === 0 }],
    [sortName, sortOrder],
  )

  // Saved pinning stays in the persisted left/right shape; map it to the
  // logical start/end regions only at the table boundary.
  const columnPinningState = useMemo(
    () => ({
      start: columnPinning.left ?? [],
      end: columnPinning.right ?? [],
    }),
    [columnPinning],
  )

  const table = useTable({
    features: shipInfoTableFeatures,
    data,
    columns,
    state: {
      sorting,
      globalFilter: globalFilterValue,
      columnOrder,
      columnVisibility,
      columnPinning: columnPinningState,
      columnSizing,
    },
    onGlobalFilterChange: () => {
      // Global filter is derived from the connected filter props.
    },
    globalFilterFn,
    enableFilters: true,
    enableGlobalFilter: true,
    enableColumnPinning: true,
  })

  const calculateLayout = useCallback(() => {
    const scroller = tableContainerRef.current
    if (!scroller) return

    const columns = Object.entries(headerRefs.current).flatMap(
      ([id, cell]) => {
        if (id === 'rowIndex' || !cell) return []
        const title = cell.querySelector<HTMLElement>('[data-title-label]')
        const measured = title?.scrollWidth ?? 0
        const baseWidth = baseColumnWidths.get(id) ?? 100
        return [
          {
            baseWidth,
            id,
            minWidth: Math.max(baseWidth, Math.ceil(measured)),
          },
        ]
      },
    )

    const next = distributeColumnWidths(
      columns,
      scroller.clientWidth,
      ROW_INDEX_WIDTH,
    )
    setColumnSizing((previous) => {
      const keys = Object.keys(next)
      const unchanged =
        keys.length === Object.keys(previous).length &&
        keys.every(
          (key) => Math.abs((previous[key] ?? 0) - (next[key] ?? 0)) < 0.01,
        )
      return unchanged ? previous : next
    })
  }, [])

  useLayoutEffect(() => {
    calculateLayout()
  }, [calculateLayout, columnOrder, columnVisibility, i18n.language])

  useLayoutEffect(() => {
    const scroller = tableContainerRef.current
    if (!scroller || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => calculateLayout())
    observer.observe(scroller)
    return () => observer.disconnect()
  }, [calculateLayout])

  // Get filtered rows from table
  const { rows } = table.getRowModel()

  // Store filtered ship IDs in atom for export to use
  const setFilteredShipIds = useSetAtom(filteredShipIdsAtom)
  useEffect(() => {
    const filteredIds = rows.map((row) => row.original.shipData.ship.api_id)
    setFilteredShipIds(filteredIds)
  }, [rows, setFilteredShipIds])

  // Virtualizer for rows
  const rowVirtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => tableContainerRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 10,
  })

  const virtualRows = rowVirtualizer.getVirtualItems()
  const totalSize = rowVirtualizer.getTotalSize()

  return (
    <TableWrapper ref={tableContainerRef} className="ship-info-scrollable">
      {hasSpacer && <Spacer />}
      <TableContainer>
        <TableHeader>
          {table.getHeaderGroups().map((headerGroup) => (
            <React.Fragment key={headerGroup.id}>
              {headerGroup.headers.map((header) => {
                const isPinned = header.column.getIsPinned()
                const offset = isPinned
                  ? isPinned === 'start'
                    ? header.column.getStart('start')
                    : header.column.getAfter('end')
                  : undefined
                return (
                  <HeaderCell
                    key={header.id}
                    ref={(element) => {
                      headerRefs.current[header.column.id] = element
                    }}
                    role="columnheader"
                    data-column-id={header.column.id}
                    aria-sort={
                      header.column.id === sortName
                        ? sortOrder
                          ? 'ascending'
                          : 'descending'
                        : undefined
                    }
                    width={header.column.getSize()}
                    $isPinned={isPinned}
                    $offset={offset}
                    $sortTint={
                      header.column.id === sortName
                        ? sortOrder
                          ? 'ascending'
                          : 'descending'
                        : undefined
                    }
                  >
                    {flexRender(
                      header.column.columnDef.header,
                      header.getContext(),
                    )}
                  </HeaderCell>
                )
              })}
            </React.Fragment>
          ))}
        </TableHeader>
        <TableBody style={{ height: `${totalSize}px` }}>
          {virtualRows.map((virtualRow) => {
            const row = rows[virtualRow.index]
            return (
              <Row
                key={row.id}
                $isEven={virtualRow.index % 2 === 0}
                style={{
                  transform: `translateY(${virtualRow.start}px)`,
                  height: `${virtualRow.size}px`,
                }}
              >
                {row.getVisibleCells().map((cell) => {
                  const isPinned = cell.column.getIsPinned()
                  const offset = isPinned
                    ? isPinned === 'start'
                      ? cell.column.getStart('start')
                      : cell.column.getAfter('end')
                    : undefined
                  return (
                    <HeaderCell
                      key={cell.id}
                      width={cell.column.getSize()}
                      $isPinned={isPinned}
                      $offset={offset}
                    >
                      {flexRender(
                        cell.column.columnDef.cell,
                        cell.getContext(),
                      )}
                    </HeaderCell>
                  )
                })}
              </Row>
            )
          })}
        </TableBody>
      </TableContainer>
    </TableWrapper>
  )
}

interface ReduxState {
  config: Record<string, any>
  [key: string]: any
}

interface MappedProps {
  allShipsData: IShipRawData[]
  shipTypes: number[]
  expeditionShips: number[]
  filterConfig: any
  filterSettings: any
  circularRemodelIds: Set<number>
  columnOrder: string[]
  columnVisibility: Record<string, boolean>
  columnPinning: {
    left?: string[]
    right?: string[]
  }
  sortName: string
  sortOrder: number
}

const sortNameSelector = (state: ReduxState): string =>
  lodashGet(state.config, 'plugin.ShipInfo.sortName', 'lv')

const sortOrderSelector = (state: ReduxState): number =>
  lodashGet(state.config, 'plugin.ShipInfo.sortOrder', 0)

const mapStateToProps = (state: ReduxState): MappedProps => ({
  allShipsData: allShipRowsSelector(state as any) as IShipRawData[],
  shipTypes: shipTypesSelecor(state as any) as number[],
  expeditionShips: expeditionShipsSelector(state as any) as number[],
  filterConfig: shipInfoConfigSelector(state as any),
  filterSettings: shipInfoFiltersSelector(state as any),
  circularRemodelIds: circularRemodelShipIdsSelector(state as any),
  columnOrder: columnOrderSelector(state as any) as string[],
  columnVisibility: columnVisibilitySelector(state as any) as Record<
    string,
    boolean
  >,
  columnPinning: columnPinningSelector(state as any) as {
    left?: string[]
    right?: string[]
  },
  sortName: sortNameSelector(state),
  sortOrder: sortOrderSelector(state),
})

const ShipInfoTableArea = connect(mapStateToProps)(ShipInfoTableAreaBase)

export const TableView = (props: object) => (
  <WindowEnv.Consumer>
    {({ window }) => <ShipInfoTableArea window={window} {...props} />}
  </WindowEnv.Consumer>
)
