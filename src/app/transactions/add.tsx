import Ionicons from '@expo/vector-icons/Ionicons';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useEffect } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { AppHeader } from '@/components/common';
import {
  TransactionForm,
  type TransactionFormValues,
} from '@/components/forms/TransactionForm';
import { Radius, Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { isMoneyAssistantBackendConfigured } from '@/services/assistant/moneyAssistantService';
import { useAppStore } from '@/store/app-store';
import type { TransactionType } from '@/types/models';
import { isValidISODate } from '@/utils/date';

export default function AddTransactionScreen() {
  const theme = useTheme();
  const router = useRouter();
  const params = useLocalSearchParams<{ type?: string; date?: string }>();

  const settings = useAppStore((s) => s.settings);
  const accounts = useAppStore((s) => s.accounts);
  const lastUsedAccountByTypeCurrency = useAppStore((s) => s.lastUsedAccountByTypeCurrency);
  const categories = useAppStore((s) => s.categories);
  const tags = useAppStore((s) => s.tags);
  const paymentMethods = useAppStore((s) => s.paymentMethods);
  const currencies = useAppStore((s) => s.currencies);
  const createTransaction = useAppStore((s) => s.createTransaction);
  const createTag = useAppStore((s) => s.createTag);
  const clearTransactionDraft = useAppStore((s) => s.clearTransactionDraft);

  useEffect(() => {
    return () => {
      useAppStore.getState().clearTransactionDraft();
    };
  }, []);

  const initialType: TransactionType =
    params.type === 'income' || params.type === 'expense' ? params.type : 'expense';
  const initialDate =
    typeof params.date === 'string' && isValidISODate(params.date)
      ? params.date
      : undefined;

  const handleClose = () => {
    clearTransactionDraft();
    if (router.canGoBack()) {
      router.back();
    } else {
      router.replace('/(tabs)');
    }
  };

  const handleSubmit = async (values: TransactionFormValues) => {
    await createTransaction({
      ...values,
      requireExplicitAccount: true,
    });
    clearTransactionDraft();
    if (router.canGoBack()) {
      router.back();
    } else {
      router.replace('/(tabs)');
    }
  };

  const assistantEnabled = isMoneyAssistantBackendConfigured();

  return (
    <SafeAreaView
      edges={['top', 'bottom', 'left', 'right']}
      style={[styles.safeArea, { backgroundColor: theme.background }]}>
      <View style={styles.headerWrap}>
        <AppHeader
          title="New Transaction"
          showBack
          onBackPress={handleClose}
          rightAction={
            assistantEnabled ? (
              <Pressable
                onPress={() => router.push('/assistant')}
                accessibilityRole="button"
                accessibilityLabel="Open AI Money Assistant"
                style={({ pressed }) => [
                  styles.aiButton,
                  {
                    backgroundColor: theme.primarySoft,
                    borderColor: theme.primary,
                    opacity: pressed ? 0.72 : 1,
                  },
                ]}>
                <Ionicons name="sparkles-outline" size={14} color={theme.primary} />
                <Text style={[styles.aiButtonText, { color: theme.primary }]}>AI</Text>
              </Pressable>
            ) : undefined
          }
        />
      </View>

      <TransactionForm
        defaultCurrencyCode={settings.currencyCode}
        dateFormat={settings.dateFormat}
        accounts={accounts}
        lastUsedAccountByTypeCurrency={lastUsedAccountByTypeCurrency}
        categories={categories}
        tags={tags}
        paymentMethods={paymentMethods}
        currencies={currencies}
        initialValues={{
          type: initialType,
          transactionDate: initialDate,
        }}
        submitLabel="Save Transaction"
        onCreateTag={createTag}
        onSubmit={handleSubmit}
        onCancel={handleClose}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safeArea: {
    flex: 1,
  },
  headerWrap: {
    paddingHorizontal: Spacing.three,
    paddingTop: Spacing.two,
  },
  aiButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: Spacing.two + 2,
    paddingVertical: 6,
    borderRadius: Radius.full,
    borderWidth: 1,
  },
  aiButtonText: {
    fontSize: 12,
    fontWeight: '700',
  },
});
