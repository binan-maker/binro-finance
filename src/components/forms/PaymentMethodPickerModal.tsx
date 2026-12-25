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
import type { PaymentMethodRecord } from '@/types/models';
import { validatePaymentMethodName } from '@/utils/validation';

export const PAYMENT_METHOD_SEARCH_THRESHOLD = 4;

interface PaymentMethodPickerModalProps {
  visible: boolean;
  paymentMethods: readonly PaymentMethodRecord[];
  selectedId: string | null;
  selectedName: string;
  onSelect: (method: PaymentMethodRecord) => void;
  onCreateMethod?: (input: { name: string; icon?: string }) => Promise<PaymentMethodRecord>;
  onClose: () => void;
}

export function PaymentMethodPickerModal({
  visible,
  paymentMethods,
  selectedId,
  selectedName,
  onSelect,
  onCreateMethod,
  onClose,
}: PaymentMethodPickerModalProps) {
  const theme = useTheme();
  const [search, setSearch] = useState('');
  const [newName, setNewName] = useState('');
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const visibleMethods = useMemo(
    () => paymentMethods.filter((pm) => !pm.isArchived || pm.id === selectedId),
    [paymentMethods, selectedId],
  );

  const filteredMethods = useMemo(() => {
    const term = search.trim().toLowerCase();
    if (!term) return visibleMethods;
    return visibleMethods.filter((pm) => pm.name.toLowerCase().includes(term));
  }, [visibleMethods, search]);

  const handleClose = () => {
    setSearch('');
    setNewName('');
    setError(null);
    onClose();
  };

  const handleQuickCreate = async () => {
    if (!onCreateMethod || creating) return;
    const check = validatePaymentMethodName(newName);
    if (!check.valid || !check.value) {
      setError(check.error ?? 'Invalid payment method name.');
      return;
    }
    setError(null);
    setCreating(true);
    try {
      const created = await onCreateMethod({ name: check.value, icon: 'wallet' });
      onSelect(created);
      setSearch('');
      setNewName('');
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to add payment method.');
    } finally {
      setCreating(false);
    }
  };

  return (
    <BottomSheetModal visible={visible} onClose={handleClose} keyboardAvoiding>
      <View style={styles.sheetHeader}>
        <Text style={[styles.sheetTitle, { color: theme.text }]}>
          Select Payment Method
        </Text>
        <Pressable
          onPress={handleClose}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel="Close payment method selector">
          <Ionicons name="chevron-down" size={22} color={theme.textSecondary} />
        </Pressable>
      </View>

      {visibleMethods.length > PAYMENT_METHOD_SEARCH_THRESHOLD ? (
        <View
          style={[
            styles.searchBox,
            { backgroundColor: theme.surfaceElevated, borderColor: theme.border },
          ]}>
          <Ionicons name="search" size={18} color={theme.textMuted} />
          <TextInput
            value={search}
            onChangeText={setSearch}
            placeholder="Search payment methods..."
            placeholderTextColor={theme.textMuted}
            style={[styles.searchInput, { color: theme.text }]}
            autoCorrect={false}
          />
          {search.length > 0 ? (
            <Pressable
              onPress={() => setSearch('')}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel="Clear payment method search">
              <Ionicons name="close-circle" size={18} color={theme.textMuted} />
            </Pressable>
          ) : null}
        </View>
      ) : null}

      <FlatList
        data={filteredMethods}
        keyExtractor={(item) => item.id}
        style={styles.list}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        nestedScrollEnabled
        showsVerticalScrollIndicator
        contentContainerStyle={styles.listContent}
        ListEmptyComponent={
          <Text style={[styles.emptyText, { color: theme.textSecondary }]}>
            No matching payment methods found.
          </Text>
        }
        renderItem={({ item }) => {
          const selected =
            (selectedId !== null && item.id === selectedId) ||
            (!selectedId &&
              selectedName.length > 0 &&
              item.name.toLowerCase() === selectedName.toLowerCase());
          return (
            <Pressable
              onPress={() => {
                onSelect(item);
                setSearch('');
                setNewName('');
                setError(null);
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
                color={theme.primary}
                imageUri={item.imageUri}
                size={36}
              />
              <View style={styles.rowText}>
                <Text style={[styles.rowName, { color: theme.text }]} numberOfLines={1}>
                  {item.name}
                </Text>
                <Text style={[styles.rowSub, { color: theme.textMuted }]}>
                  {item.isArchived
                    ? 'Archived'
                    : item.isBuiltin
                      ? 'Built-in'
                      : 'Custom'}
                </Text>
              </View>
              {selected ? (
                <Ionicons name="checkmark-circle" size={20} color={theme.primary} />
              ) : null}
            </Pressable>
          );
        }}
      />

      {onCreateMethod ? (
        <View
          style={[
            styles.quickAddCard,
            { backgroundColor: theme.surfaceElevated, borderColor: theme.border },
          ]}>
          <View style={styles.quickAddRow}>
            <TextInput
              value={newName}
              onChangeText={(t) => {
                setNewName(t);
                if (error) setError(null);
              }}
              placeholder="Add custom method..."
              placeholderTextColor={theme.textMuted}
              style={[styles.quickInput, { color: theme.text }]}
              maxLength={32}
              returnKeyType="done"
              onSubmitEditing={() => void handleQuickCreate()}
            />
            <AppButton
              label="Add"
              size="sm"
              onPress={() => void handleQuickCreate()}
              loading={creating}
              disabled={creating || !newName.trim()}
            />
          </View>
          {error ? (
            <Text style={[styles.errorText, { color: theme.danger }]}>{error}</Text>
          ) : null}
        </View>
      ) : null}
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
    paddingBottom: Spacing.two,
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
  emptyText: {
    textAlign: 'center',
    paddingVertical: Spacing.four,
    fontSize: 14,
  },
  quickAddCard: {
    borderRadius: Radius.md,
    borderWidth: 1,
    padding: Spacing.two,
    gap: Spacing.one,
    flexShrink: 0,
  },
  quickAddRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.two,
  },
  quickInput: {
    flex: 1,
    fontSize: 14,
    paddingHorizontal: Spacing.one,
    paddingVertical: 6,
  },
  errorText: {
    fontSize: 12,
    fontWeight: '500',
    paddingHorizontal: Spacing.one,
  },
});
