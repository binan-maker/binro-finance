import Ionicons from '@expo/vector-icons/Ionicons';
import { useMemo, useState } from 'react';
import {
  FlatList,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';

import { BottomSheetModal, CategoryIcon } from '@/components/common';
import type { CurrencyConfig } from '@/constants/currencies';
import { Radius, Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import type { EligiblePotForExpenseItem } from '@/utils/accountSelection';
import { formatMoney } from '@/utils/money';

interface PotPickerModalProps {
  visible: boolean;
  accountName?: string | null;
  currencyCode: string;
  eligiblePots: readonly EligiblePotForExpenseItem[];
  currencies: readonly CurrencyConfig[];
  selectedPotId: string | null;
  onSelect: (potId: string | null) => void;
  onClose: () => void;
}

export function PotPickerModal({
  visible,
  accountName,
  currencyCode,
  eligiblePots,
  currencies,
  selectedPotId,
  onSelect,
  onClose,
}: PotPickerModalProps) {
  const theme = useTheme();
  const [search, setSearch] = useState('');

  const filteredPots = useMemo(() => {
    const term = search.trim().toLowerCase();
    if (!term) return eligiblePots;
    return eligiblePots.filter((item) =>
      item.pot.name.toLowerCase().includes(term),
    );
  }, [eligiblePots, search]);

  const handleClose = () => {
    setSearch('');
    onClose();
  };

  const noneSelected = selectedPotId === null;

  return (
    <BottomSheetModal visible={visible} onClose={handleClose} keyboardAvoiding>
      <View style={styles.sheetHeader}>
        <Text style={[styles.sheetTitle, { color: theme.text }]}>
          Pay from Savings Pot
        </Text>
        <Pressable
          onPress={handleClose}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel="Close savings pot selector">
          <Ionicons name="chevron-down" size={22} color={theme.textSecondary} />
        </Pressable>
      </View>

      {eligiblePots.length > 4 ? (
        <View
          style={[
            styles.searchBox,
            { backgroundColor: theme.surfaceElevated, borderColor: theme.border },
          ]}>
          <Ionicons name="search" size={18} color={theme.textMuted} />
          <TextInput
            value={search}
            onChangeText={setSearch}
            placeholder="Search savings pots..."
            placeholderTextColor={theme.textMuted}
            style={[styles.searchInput, { color: theme.text }]}
            autoCorrect={false}
          />
          {search.length > 0 ? (
            <Pressable onPress={() => setSearch('')} hitSlop={6}>
              <Ionicons name="close-circle" size={18} color={theme.textMuted} />
            </Pressable>
          ) : null}
        </View>
      ) : null}

      <FlatList
        data={filteredPots}
        keyExtractor={(item) => item.pot.id}
        style={styles.list}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        nestedScrollEnabled
        showsVerticalScrollIndicator
        contentContainerStyle={styles.listContent}
        ListHeaderComponent={
          <Pressable
            onPress={() => {
              onSelect(null);
              setSearch('');
              onClose();
            }}
            accessibilityRole="button"
            accessibilityState={{ selected: noneSelected }}
            style={[
              styles.row,
              {
                backgroundColor: noneSelected ? theme.primarySoft : 'transparent',
                borderColor: noneSelected ? theme.primary : theme.border,
              },
            ]}>
            <View
              style={[
                styles.noneIcon,
                { backgroundColor: theme.surfaceElevated },
              ]}>
              <Ionicons name="wallet-outline" size={20} color={theme.textSecondary} />
            </View>
            <View style={styles.rowText}>
              <Text style={[styles.rowName, { color: theme.text }]} numberOfLines={1}>
                None (Unreserved Balance)
              </Text>
              <Text style={[styles.rowSub, { color: theme.textMuted }]} numberOfLines={1}>
                Spend directly from unreserved funds on {accountName ?? 'account'}
              </Text>
            </View>
            {noneSelected ? (
              <Ionicons name="checkmark-circle" size={20} color={theme.primary} />
            ) : null}
          </Pressable>
        }
        ListEmptyComponent={
          <View style={styles.emptyWrap}>
            <Text style={[styles.emptyText, { color: theme.textSecondary }]}>
              {eligiblePots.length === 0
                ? `No savings pots have funds reserved on ${accountName ?? 'this account'}.`
                : 'No matching savings pots found.'}
            </Text>
          </View>
        }
        renderItem={({ item }) => {
          const selected = item.pot.id === selectedPotId;
          const availableFormatted = formatMoney(
            item.availableOnAccountMinor,
            currencyCode,
            { catalog: currencies },
          );

          return (
            <Pressable
              onPress={() => {
                onSelect(item.pot.id);
                setSearch('');
                onClose();
              }}
              accessibilityRole="button"
              accessibilityState={{ selected }}
              style={[
                styles.row,
                {
                  backgroundColor: selected ? theme.primarySoft : 'transparent',
                  borderColor: selected ? theme.primary : theme.border,
                },
              ]}>
              <CategoryIcon
                icon={item.pot.icon}
                color={item.pot.color}
                size={36}
              />
              <View style={styles.rowText}>
                <Text style={[styles.rowName, { color: theme.text }]} numberOfLines={1}>
                  {item.pot.name}
                  {item.pot.isArchived ? ' (Archived)' : ''}
                </Text>
                <Text style={[styles.rowSub, { color: theme.textMuted }]} numberOfLines={1}>
                  {availableFormatted} available on {accountName ?? 'account'}
                </Text>
              </View>
              {selected ? (
                <Ionicons name="checkmark-circle" size={20} color={theme.primary} />
              ) : null}
            </Pressable>
          );
        }}
      />
    </BottomSheetModal>
  );
}

const styles = StyleSheet.create({
  sheetHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    flexShrink: 0,
  },
  sheetTitle: {
    fontSize: 18,
    fontWeight: '700',
  },
  searchBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.two,
    borderRadius: Radius.md,
    borderWidth: 1,
    paddingHorizontal: Spacing.three - 2,
    minHeight: 42,
    flexShrink: 0,
  },
  searchInput: {
    flex: 1,
    fontSize: 14,
    paddingVertical: 8,
  },
  list: {
    flexShrink: 1,
    flexGrow: 0,
  },
  listContent: {
    gap: Spacing.two,
    paddingBottom: Spacing.five,
  },
  noneIcon: {
    width: 36,
    height: 36,
    borderRadius: Radius.full,
    alignItems: 'center',
    justifyContent: 'center',
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.two + 2,
    padding: Spacing.two + 2,
    borderRadius: Radius.md,
    borderWidth: 1,
  },
  rowText: {
    flex: 1,
    gap: 1,
  },
  rowName: {
    fontSize: 15,
    fontWeight: '600',
  },
  rowSub: {
    fontSize: 12,
  },
  emptyWrap: {
    alignItems: 'center',
    paddingVertical: Spacing.three,
  },
  emptyText: {
    textAlign: 'center',
    fontSize: 14,
  },
});
