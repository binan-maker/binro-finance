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

import { AppButton, BottomSheetModal, CategoryIcon } from '@/components/common';
import { Radius, Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import type { Account, TransactionType } from '@/types/models';
import {
  ACCOUNT_TYPE_LABELS,
  getEligibleAccountsForTransaction,
} from '@/utils/accountSelection';

interface AccountPickerModalProps {
  visible: boolean;
  type: TransactionType;
  currencyCode: string;
  accounts: readonly Account[];
  selectedId: string | null;
  allowArchivedAccountId?: string | null;
  onSelect: (account: Account) => void;
  onCreateAccountPress?: () => void;
  onClose: () => void;
}

export function AccountPickerModal({
  visible,
  type,
  currencyCode,
  accounts,
  selectedId,
  allowArchivedAccountId,
  onSelect,
  onCreateAccountPress,
  onClose,
}: AccountPickerModalProps) {
  const theme = useTheme();
  const [search, setSearch] = useState('');

  const eligibleAccounts = useMemo(
    () =>
      getEligibleAccountsForTransaction(accounts, {
        type,
        currencyCode,
        allowArchivedAccountId,
      }),
    [accounts, type, currencyCode, allowArchivedAccountId],
  );

  const filteredAccounts = useMemo(() => {
    const term = search.trim().toLowerCase();
    if (!term) return eligibleAccounts;
    return eligibleAccounts.filter((acc) => {
      const typeLabel = ACCOUNT_TYPE_LABELS[acc.type].toLowerCase();
      return (
        acc.name.toLowerCase().includes(term) ||
        typeLabel.includes(term) ||
        acc.currencyCode.toLowerCase().includes(term)
      );
    });
  }, [eligibleAccounts, search]);

  const handleClose = () => {
    setSearch('');
    onClose();
  };

  return (
    <BottomSheetModal visible={visible} onClose={handleClose} keyboardAvoiding>
      <View style={styles.sheetHeader}>
        <Text style={[styles.sheetTitle, { color: theme.text }]}>
          Select Account
        </Text>
        <Pressable
          onPress={handleClose}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel="Close account selector">
          <Ionicons name="chevron-down" size={22} color={theme.textSecondary} />
        </Pressable>
      </View>

      {eligibleAccounts.length > 4 ? (
        <View
          style={[
            styles.searchBox,
            { backgroundColor: theme.surfaceElevated, borderColor: theme.border },
          ]}>
          <Ionicons name="search" size={18} color={theme.textMuted} />
          <TextInput
            value={search}
            onChangeText={setSearch}
            placeholder="Search accounts or types..."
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
        data={filteredAccounts}
        keyExtractor={(item) => item.id}
        style={styles.list}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        nestedScrollEnabled
        showsVerticalScrollIndicator
        contentContainerStyle={styles.listContent}
        ListEmptyComponent={
          <View style={styles.emptyWrap}>
            <Text style={[styles.emptyText, { color: theme.textSecondary }]}>
              {eligibleAccounts.length === 0
                ? `No eligible ${currencyCode.toUpperCase()} accounts for ${
                    type === 'income' ? 'income' : 'expense'
                  } transactions.`
                : 'No matching accounts found.'}
            </Text>
            {onCreateAccountPress ? (
              <AppButton
                label="Create or Manage Accounts"
                variant="outline"
                onPress={() => {
                  setSearch('');
                  onClose();
                  onCreateAccountPress();
                }}
              />
            ) : null}
          </View>
        }
        renderItem={({ item }) => {
          const selected = item.id === selectedId;
          const typeLabel = ACCOUNT_TYPE_LABELS[item.type];
          const metaParts = [typeLabel, item.currencyCode];
          if (item.isDefault) metaParts.push('Default');
          if (item.isArchived) metaParts.push('Archived');

          return (
            <Pressable
              onPress={() => {
                onSelect(item);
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
                icon={item.icon}
                color={item.color}
                size={36}
              />
              <View style={styles.rowText}>
                <Text style={[styles.rowName, { color: theme.text }]} numberOfLines={1}>
                  {item.name}
                </Text>
                <Text style={[styles.rowSub, { color: theme.textMuted }]} numberOfLines={1}>
                  {metaParts.join(' · ')}
                </Text>
              </View>
              {selected ? (
                <Ionicons name="checkmark-circle" size={20} color={theme.primary} />
              ) : null}
            </Pressable>
          );
        }}
        ListFooterComponent={
          eligibleAccounts.length > 0 && onCreateAccountPress ? (
            <Pressable
              onPress={() => {
                setSearch('');
                onClose();
                onCreateAccountPress();
              }}
              accessibilityRole="button"
              style={[styles.manageFooter, { borderColor: theme.border }]}>
              <Ionicons name="add-circle-outline" size={18} color={theme.primary} />
              <Text style={[styles.manageFooterText, { color: theme.primary }]}>
                Create or Manage Accounts
              </Text>
            </Pressable>
          ) : undefined
        }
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
    gap: Spacing.two,
    paddingVertical: Spacing.four,
  },
  emptyText: {
    textAlign: 'center',
    fontSize: 14,
  },
  manageFooter: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: Spacing.one + 2,
    paddingVertical: Spacing.two + 2,
    marginTop: Spacing.one,
    borderRadius: Radius.md,
    borderWidth: 1,
    borderStyle: 'dashed',
  },
  manageFooterText: {
    fontSize: 13,
    fontWeight: '600',
  },
});
