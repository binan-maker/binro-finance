import { useLocalSearchParams, useRouter } from 'expo-router';
import { useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import {
  AppButton,
  AppCard,
  AppHeader,
  AppScreen,
  CategoryIcon,
  ConfirmDialog,
  EmptyState,
  LoadingState,
} from '@/components/common';
import {
  TransactionForm,
  type TransactionFormValues,
} from '@/components/forms/TransactionForm';
import { Radius, Spacing } from '@/constants/theme';
import { repositories } from '@/database/repositories';
import { useTheme } from '@/hooks/use-theme';
import { getExpenseSpendOperationForTransaction } from '@/services/calculations/financialCalculations';
import { useAppStore } from '@/store/app-store';
import type { SyncConflictRecord, SyncConflictResolution, Transaction } from '@/types/models';
import { formatDateForDisplay, formatDateTimeForDisplay } from '@/utils/date';
import { resolveTransactionAccountDisplay } from '@/utils/accountSelection';
import { formatMoney } from '@/utils/money';
import { computeTaxBreakdown, getTaxComponentLabel } from '@/utils/tax';

export default function TransactionDetailsScreen() {
  const theme = useTheme();
  const router = useRouter();
  const { id } = useLocalSearchParams<{ id: string }>();

  const settings = useAppStore((s) => s.settings);
  const accounts = useAppStore((s) => s.accounts);
  const lastUsedAccountByTypeCurrency = useAppStore((s) => s.lastUsedAccountByTypeCurrency);
  const categories = useAppStore((s) => s.categories);
  const tags = useAppStore((s) => s.tags);
  const paymentMethods = useAppStore((s) => s.paymentMethods);
  const currencies = useAppStore((s) => s.currencies);
  const transactions = useAppStore((s) => s.transactions);
  const savingsPots = useAppStore((s) => s.savingsPots);
  const savingsPotOperations = useAppStore((s) => s.savingsPotOperations);
  const openSyncConflicts = useAppStore((s) => s.openSyncConflicts);
  const updateTransaction = useAppStore((s) => s.updateTransaction);
  const deleteTransaction = useAppStore((s) => s.deleteTransaction);
  const resolveSyncConflict = useAppStore((s) => s.resolveSyncConflict);
  const createTag = useAppStore((s) => s.createTag);
  const clearTransactionDraft = useAppStore((s) => s.clearTransactionDraft);

  const txFromStore = transactions.find((t) => t.id === id) ?? null;
  const [fetchedTx, setFetchedTx] = useState<Transaction | null>(null);
  const [loading, setLoading] = useState(!txFromStore && Boolean(id));
  const [isEditing, setIsEditing] = useState(false);
  const [deleteDialogVisible, setDeleteDialogVisible] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [resolvingConflictId, setResolvingConflictId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const loadedTx = txFromStore ?? fetchedTx;

  useEffect(() => {
    if (txFromStore || !id) {
      return;
    }

    let active = true;
    repositories.transactions
      .getById(id)
      .then((found) => {
        if (active) {
          setFetchedTx(found);
          setLoading(false);
        }
      })
      .catch(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [id, txFromStore]);

  useEffect(() => {
    return () => {
      useAppStore.getState().clearTransactionDraft();
    };
  }, []);

  if (loading) {
    return (
      <AppScreen>
        <AppHeader title="Transaction Details" showBack />
        <LoadingState message="Loading transaction..." />
      </AppScreen>
    );
  }

  if (!loadedTx) {
    return (
      <AppScreen>
        <AppHeader title="Transaction Details" showBack />
        <EmptyState
          icon="alert-circle-outline"
          title="Transaction not found"
          description="This transaction may have been deleted."
          actionLabel="Go Back"
          onAction={() => router.back()}
        />
      </AppScreen>
    );
  }

  const category = loadedTx.categoryId
    ? categories.find((c) => c.id === loadedTx.categoryId)
    : undefined;
  const linkedAccount = loadedTx.accountId
    ? (accounts.find((a) => a.id === loadedTx.accountId) ?? null)
    : null;
  const accountDisplay = resolveTransactionAccountDisplay(loadedTx.accountId, linkedAccount);
  const linkedSpendOp =
    loadedTx.type === 'expense'
      ? getExpenseSpendOperationForTransaction(loadedTx.id, savingsPotOperations)
      : null;
  const linkedPotId = loadedTx.savingsPotId ?? linkedSpendOp?.sourcePotId ?? null;
  const linkedPot = linkedPotId
    ? (savingsPots.find((p) => p.id === linkedPotId) ?? null)
    : null;
  const attachedTags = tags.filter((t) => (loadedTx.tagIds ?? []).includes(t.id));
  const taxComponents = loadedTx.taxComponents ?? [];
  const taxBreakdown =
    taxComponents.length > 0
      ? computeTaxBreakdown(loadedTx.amountMinor, taxComponents)
      : null;
  const txConflicts = openSyncConflicts.filter(
    (c) => c.transactionId === loadedTx.id && c.status === 'open',
  );
  const activeConflict: SyncConflictRecord | null = txConflicts[0] ?? null;
  const isIncome = loadedTx.type === 'income';
  const signedAmount = isIncome ? loadedTx.amountMinor : -loadedTx.amountMinor;

  const handleResolveConflict = async (
    conflictId: string,
    resolution: SyncConflictResolution,
  ) => {
    if (resolvingConflictId) return;
    setResolvingConflictId(conflictId);
    setActionError(null);
    try {
      await resolveSyncConflict({ conflictId, resolution });
    } catch (err) {
      setActionError(
        err instanceof Error
          ? err.message
          : 'Unable to resolve sync conflict. Your saved snapshot was kept.',
      );
    } finally {
      setResolvingConflictId(null);
    }
  };

  const handleUpdate = async (values: TransactionFormValues) => {
    // Protect historical currency on existing transaction edits
    await updateTransaction(loadedTx.id, {
      ...values,
      currencyCode: loadedTx.currencyCode,
    });
    clearTransactionDraft();
    setIsEditing(false);
  };

  const handleDelete = async () => {
    if (deleting) return;
    setDeleting(true);
    setActionError(null);
    try {
      await deleteTransaction(loadedTx.id);
      setDeleteDialogVisible(false);
      if (router.canGoBack()) {
        router.back();
      } else {
        router.replace('/(tabs)/transactions');
      }
    } catch {
      setDeleteDialogVisible(false);
      setActionError('Unable to delete transaction. Please try again.');
    } finally {
      setDeleting(false);
    }
  };

  if (isEditing) {
    const exitEditing = () => {
      clearTransactionDraft();
      setIsEditing(false);
    };

    return (
      <SafeAreaView
        edges={['top', 'bottom', 'left', 'right']}
        style={[styles.editSafeArea, { backgroundColor: theme.background }]}>
        <View style={styles.editHeaderWrap}>
          <AppHeader
            title="Edit Transaction"
            showBack
            onBackPress={exitEditing}
          />
        </View>
        <TransactionForm
          transactionId={loadedTx.id}
          defaultCurrencyCode={loadedTx.currencyCode}
          dateFormat={settings.dateFormat}
          accounts={accounts}
          lastUsedAccountByTypeCurrency={lastUsedAccountByTypeCurrency}
          categories={categories}
          tags={tags}
          paymentMethods={paymentMethods}
          currencies={currencies}
          isEditing
          initialValues={{
            type: loadedTx.type,
            title: loadedTx.title,
            amountMinor: loadedTx.amountMinor,
            currencyCode: loadedTx.currencyCode,
            accountId: loadedTx.accountId ?? null,
            savingsPotId: linkedPotId,
            categoryId: loadedTx.categoryId,
            paymentMethodId: loadedTx.paymentMethodId,
            paymentMethod: loadedTx.paymentMethod,
            tagIds: loadedTx.tagIds,
            taxComponents: loadedTx.taxComponents,
            transactionDate: loadedTx.transactionDate,
            note: loadedTx.note,
          }}
          submitLabel="Save Changes"
          onCreateTag={createTag}
          onSubmit={handleUpdate}
          onCancel={exitEditing}
        />
      </SafeAreaView>
    );
  }

  return (
    <AppScreen
      edges={['top', 'bottom', 'left', 'right']}
      footer={
        <View style={styles.footerActions}>
          <View style={styles.footerBtnWrap}>
            <AppButton
              label="Edit Transaction"
              onPress={() => setIsEditing(true)}
              fullWidth
            />
          </View>
          <View style={styles.footerBtnWrap}>
            <AppButton
              label="Delete Transaction"
              variant="danger"
              onPress={() => setDeleteDialogVisible(true)}
              fullWidth
            />
          </View>
        </View>
      }>
      <AppHeader title="Transaction Details" showBack />

      <AppCard>
        <View style={styles.heroTop}>
          <CategoryIcon
            icon={category?.icon}
            color={category?.color}
            imageUri={category?.imageUri}
            size={48}
          />
          <View
            style={[
              styles.typeBadge,
              {
                backgroundColor: isIncome
                  ? theme.incomeSoft
                  : theme.expenseSoft,
              },
            ]}>
            <Text
              style={[
                styles.typeText,
                { color: isIncome ? theme.income : theme.expense },
              ]}>
              {isIncome ? 'Income' : 'Expense'}
            </Text>
          </View>
        </View>

        <Text style={[styles.txTitle, { color: theme.text }]}>
          {loadedTx.title}
        </Text>
        <Text
          style={[
            styles.txAmount,
            { color: isIncome ? theme.income : theme.expense },
          ]}>
          {formatMoney(signedAmount, loadedTx.currencyCode, {
            showSign: true,
            catalog: currencies,
          })}
        </Text>
      </AppCard>

      {activeConflict ? (
        <AppCard>
          <View style={styles.conflictWrap}>
            <Text style={[styles.conflictTitle, { color: theme.danger }]}>
              Sync conflict needs review
            </Text>
            <Text style={[styles.conflictBody, { color: theme.textSecondary }]}>
              {activeConflict.message}
            </Text>
            <View style={styles.conflictActions}>
              {activeConflict.remotePayload ? (
                <AppButton
                  label="Keep synced version"
                  variant="outline"
                  loading={resolvingConflictId === activeConflict.id}
                  disabled={Boolean(resolvingConflictId)}
                  onPress={() => void handleResolveConflict(activeConflict.id, 'kept_remote')}
                />
              ) : null}
              <AppButton
                label="Review & adjust"
                variant="outline"
                disabled={Boolean(resolvingConflictId)}
                onPress={() => setIsEditing(true)}
              />
              <AppButton
                label="Use my tax breakdown"
                loading={resolvingConflictId === activeConflict.id}
                disabled={Boolean(resolvingConflictId)}
                onPress={() =>
                  void handleResolveConflict(activeConflict.id, 'replaced_remote')
                }
              />
            </View>
          </View>
        </AppCard>
      ) : null}

      <AppCard>
        <DetailRow
          label="Category"
          value={category?.name ?? loadedTx.categoryNameSnapshot}
        />
        <View style={[styles.divider, { backgroundColor: theme.border }]} />
        <DetailRow
          label="Date"
          value={formatDateForDisplay(
            loadedTx.transactionDate,
            settings.dateFormat,
          )}
        />
        <View style={[styles.divider, { backgroundColor: theme.border }]} />
        <DetailRow label="Currency" value={loadedTx.currencyCode} />
        <View style={[styles.divider, { backgroundColor: theme.border }]} />
        <DetailRow label="Account" value={accountDisplay.detailLabel} />
        {linkedPot ? (
          <>
            <View style={[styles.divider, { backgroundColor: theme.border }]} />
            <Pressable
              onPress={() => router.push(`/pots/${linkedPot.id}`)}
              accessibilityRole="button"
              style={styles.detailRow}>
              <Text style={[styles.detailLabel, { color: theme.textSecondary }]}>
                Paid from Pot
              </Text>
              <Text style={[styles.detailValue, { color: theme.primary }]}>
                {linkedPot.name}
                {linkedPot.isArchived ? ' (Archived)' : ''}
              </Text>
            </Pressable>
            <View style={[styles.divider, { backgroundColor: theme.border }]} />
            <DetailRow
              label="Pot Amount Consumed"
              value={formatMoney(
                linkedSpendOp?.amountMinor ?? loadedTx.amountMinor,
                loadedTx.currencyCode,
                { catalog: currencies },
              )}
            />
          </>
        ) : null}
        <View style={[styles.divider, { backgroundColor: theme.border }]} />
        <DetailRow label="Payment Method" value={loadedTx.paymentMethod} />

        {taxBreakdown ? (
          <>
            <View style={[styles.divider, { backgroundColor: theme.border }]} />
            <View style={styles.taxDetailsSection}>
              <Text style={[styles.detailLabel, { color: theme.textSecondary }]}>
                Tax Breakdown (included in total)
              </Text>
              {taxComponents.map((component) => (
                <View key={component.id} style={styles.taxBreakdownRow}>
                  <Text style={[styles.taxComponentLabel, { color: theme.textSecondary }]}>
                    {getTaxComponentLabel(component)}
                  </Text>
                  <Text style={[styles.taxComponentValue, { color: theme.text }]}>
                    {formatMoney(component.amountMinor, loadedTx.currencyCode, {
                      catalog: currencies,
                    })}
                  </Text>
                </View>
              ))}
              <View style={styles.taxBreakdownRow}>
                <Text style={[styles.taxComponentLabel, { color: theme.textSecondary }]}>
                  Base Amount
                </Text>
                <Text style={[styles.taxComponentValue, { color: theme.text }]}>
                  {formatMoney(taxBreakdown.baseAmountMinor, loadedTx.currencyCode, {
                    catalog: currencies,
                  })}
                </Text>
              </View>
              <View style={styles.taxBreakdownRow}>
                <Text style={[styles.taxTotalLabel, { color: theme.text }]}>
                  Total Tax
                </Text>
                <Text style={[styles.taxTotalLabel, { color: theme.text }]}>
                  {formatMoney(taxBreakdown.totalTaxMinor, loadedTx.currencyCode, {
                    catalog: currencies,
                  })}
                </Text>
              </View>
            </View>
          </>
        ) : null}

        {attachedTags.length > 0 ? (
          <>
            <View style={[styles.divider, { backgroundColor: theme.border }]} />
            <View style={styles.tagsRow}>
              <Text style={[styles.detailLabel, { color: theme.textSecondary }]}>
                Tags
              </Text>
              <View style={styles.tagsWrap}>
                {attachedTags.map((tag) => (
                  <View
                    key={tag.id}
                    style={[
                      styles.tagChip,
                      {
                        backgroundColor: theme.backgroundSelected,
                        borderColor: theme.border,
                      },
                    ]}>
                    <View style={[styles.tagDot, { backgroundColor: tag.color }]} />
                    <Text style={[styles.tagText, { color: theme.text }]}>
                      {tag.name}
                    </Text>
                  </View>
                ))}
              </View>
            </View>
          </>
        ) : null}

        <View style={[styles.divider, { backgroundColor: theme.border }]} />
        <DetailRow
          label="Note"
          value={loadedTx.note ? loadedTx.note : 'No note added'}
        />
        <View style={[styles.divider, { backgroundColor: theme.border }]} />
        <DetailRow
          label="Recorded"
          value={formatDateTimeForDisplay(loadedTx.createdAt, settings.dateFormat)}
        />
      </AppCard>

      {actionError ? (
        <Text style={[styles.errorText, { color: theme.danger }]}>
          {actionError}
        </Text>
      ) : null}

      <ConfirmDialog
        visible={deleteDialogVisible}
        title="Delete Transaction?"
        message={`Delete "${loadedTx.title}" (${formatMoney(loadedTx.amountMinor, loadedTx.currencyCode, { catalog: currencies })})? Your balance and reports will update immediately.`}
        confirmLabel="Delete"
        cancelLabel="Cancel"
        destructive
        loading={deleting}
        onConfirm={() => void handleDelete()}
        onCancel={() => setDeleteDialogVisible(false)}
      />
    </AppScreen>
  );
}

function DetailRow({ label, value }: { label: string; value: string }) {
  const theme = useTheme();
  return (
    <View style={styles.detailRow}>
      <Text style={[styles.detailLabel, { color: theme.textSecondary }]}>
        {label}
      </Text>
      <Text style={[styles.detailValue, { color: theme.text }]}>{value}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  editSafeArea: {
    flex: 1,
  },
  editHeaderWrap: {
    paddingHorizontal: Spacing.three,
    paddingTop: Spacing.two,
  },
  heroTop: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  typeBadge: {
    paddingHorizontal: Spacing.three - 2,
    paddingVertical: Spacing.one + 2,
    borderRadius: Radius.full,
  },
  typeText: {
    fontSize: 12,
    fontWeight: '700',
  },
  txTitle: {
    fontSize: 20,
    fontWeight: '700',
    marginTop: Spacing.one,
  },
  txAmount: {
    fontSize: 30,
    fontWeight: '700',
  },
  detailRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
    gap: Spacing.three,
    paddingVertical: Spacing.one,
  },
  detailLabel: {
    fontSize: 13,
    fontWeight: '600',
  },
  detailValue: {
    flex: 1,
    fontSize: 14,
    fontWeight: '500',
    textAlign: 'right',
  },
  tagsRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: Spacing.three,
    paddingVertical: Spacing.one,
  },
  tagsWrap: {
    flex: 1,
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'flex-end',
    gap: 6,
  },
  tagChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: Radius.full,
    borderWidth: 1,
  },
  tagDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
  },
  tagText: {
    fontSize: 12,
    fontWeight: '600',
  },
  divider: {
    height: 1,
    width: '100%',
  },
  errorText: {
    fontSize: 13,
    fontWeight: '600',
    textAlign: 'center',
  },
  footerActions: {
    flexDirection: 'row',
    gap: Spacing.two,
  },
  footerBtnWrap: {
    flex: 1,
  },
  conflictWrap: {
    gap: Spacing.two,
  },
  conflictTitle: {
    fontSize: 15,
    fontWeight: '700',
  },
  conflictBody: {
    fontSize: 13,
    lineHeight: 19,
  },
  conflictActions: {
    gap: Spacing.two,
    paddingTop: Spacing.one,
  },
  taxDetailsSection: {
    gap: 6,
    paddingVertical: Spacing.one,
  },
  taxBreakdownRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: Spacing.two,
  },
  taxComponentLabel: {
    fontSize: 13,
    fontWeight: '500',
  },
  taxComponentValue: {
    fontSize: 13,
    fontWeight: '600',
  },
  taxTotalLabel: {
    fontSize: 13,
    fontWeight: '700',
  },
});
