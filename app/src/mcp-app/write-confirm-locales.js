import { mapLocaleTag } from '../ui/language.js';

export const WRITE_CONFIRM_LOCALES = {
  en: {
    'confirm.title': 'Write confirmation',
    'confirm.notWritten': 'WRITE NOT PERFORMED',
    'confirm.noRequest': 'No confirmation request.',
    'confirm.hint': 'This is not a fact yet. No rate, operation or balance changes until you confirm.',
    'confirm.button': 'Confirm',
    'confirm.prompt': 'Confirm the write.',
    'confirm.sending': 'Sending…',
    'confirm.notConfirmed': 'Write not confirmed',
    'confirm.written': 'WRITE PERFORMED',
    'confirm.done': 'Done. This is a fact: the data has been written.',
    'confirm.purchaseOrdersHint': 'Grouping only. This does not change operations, balances, analytics, or duplicate checks.',
    'confirm.receiptGroupHint': 'Grouping only. Linking or removing receipts in a group never deletes operations or changes balances.',
    'confirm.purchaseOrderUnlink': 'Unlink',
    'confirm.purchaseOrderDelete': 'Delete order',
    'confirm.purchaseOrderWrite': 'Confirm grouping',
    'confirm.cancel': 'Cancel',
    'confirm.cancelled': 'Cancelled. Nothing was written.',
    'confirm.cancelledBadge': 'CANCELLED',
    'confirm.errorBadge': 'ACTION REQUIRED',
    'confirm.actionLabel': 'Tool',
    'confirm.detailsLabel': 'Parameters',
    'confirm.themeToggle': 'Toggle light/dark theme',
  },
  ru: {
    'confirm.title': 'Подтверждение записи',
    'confirm.notWritten': 'ЗАПИСЬ НЕ ВЫПОЛНЕНА',
    'confirm.noRequest': 'Нет запроса на подтверждение.',
    'confirm.hint': 'Это не факт. Курс, операция или баланс не изменятся, пока вы не подтвердите.',
    'confirm.button': 'Подтвердить',
    'confirm.prompt': 'Подтвердите запись.',
    'confirm.sending': 'Отправка…',
    'confirm.notConfirmed': 'Запись не подтверждена',
    'confirm.written': 'ЗАПИСЬ ВЫПОЛНЕНА',
    'confirm.done': 'Готово. Это факт: данные записаны.',
    'confirm.purchaseOrdersHint': 'Только группировка. Операции, балансы, аналитика и проверка дублей не меняются.',
    'confirm.receiptGroupHint': 'Только группировка. Привязка или отвязка чеков не удаляет операции и не меняет балансы.',
    'confirm.purchaseOrderUnlink': 'Отвязать',
    'confirm.purchaseOrderDelete': 'Удалить заказ',
    'confirm.purchaseOrderWrite': 'Подтвердить группировку',
    'confirm.cancel': 'Отменить',
    'confirm.cancelled': 'Отменено. Ничего не записано.',
    'confirm.cancelledBadge': 'ОТМЕНЕНО',
    'confirm.errorBadge': 'ОШИБКА',
    'confirm.actionLabel': 'Действие',
    'confirm.detailsLabel': 'Параметры',
    'confirm.themeToggle': 'Переключить светлую/тёмную тему',
  },
  de: {
    'confirm.title': 'Schreibbestätigung',
    'confirm.notWritten': 'NICHT GESPEICHERT',
    'confirm.noRequest': 'Keine Bestätigungsanfrage.',
    'confirm.hint': 'Noch keine Tatsache. Kurs, Buchung oder Saldo ändern sich erst nach Ihrer Bestätigung.',
    'confirm.button': 'Bestätigen',
    'confirm.prompt': 'Bestätigen Sie den Schreibvorgang.',
    'confirm.sending': 'Wird gesendet…',
    'confirm.notConfirmed': 'Schreibvorgang nicht bestätigt',
    'confirm.written': 'GESPEICHERT',
    'confirm.done': 'Fertig. Das ist eine Tatsache: Die Daten wurden gespeichert.',
    'confirm.purchaseOrdersHint': 'Nur Gruppierung. Operationen, Salden, Analysen und Duplikatprüfungen bleiben unverändert.',
    'confirm.receiptGroupHint': 'Nur Gruppierung. Das Verknüpfen oder Entfernen von Belegen löscht keine Buchungen und ändert keine Salden.',
    'confirm.purchaseOrderUnlink': 'Trennen',
    'confirm.purchaseOrderDelete': 'Bestellung löschen',
    'confirm.purchaseOrderWrite': 'Gruppierung bestätigen',
    'confirm.cancel': 'Abbrechen',
    'confirm.cancelled': 'Abgebrochen. Nichts wurde gespeichert.',
    'confirm.cancelledBadge': 'ABGEBROCHEN',
    'confirm.errorBadge': 'FEHLER',
    'confirm.actionLabel': 'Aktion',
    'confirm.detailsLabel': 'Parameter',
    'confirm.themeToggle': 'Helles/dunkles Design umschalten',
  },
  fr: {
    'confirm.title': "Confirmation d'écriture",
    'confirm.notWritten': 'ÉCRITURE NON EFFECTUÉE',
    'confirm.noRequest': 'Aucune demande de confirmation.',
    'confirm.hint': "Ce n'est pas encore un fait. Aucun taux, opération ou solde ne change avant votre confirmation.",
    'confirm.button': 'Confirmer',
    'confirm.prompt': "Confirmez l'écriture.",
    'confirm.sending': 'Envoi…',
    'confirm.notConfirmed': 'Écriture non confirmée',
    'confirm.written': 'ÉCRITURE EFFECTUÉE',
    'confirm.done': "Terminé. C'est un fait : les données ont été enregistrées.",
    'confirm.purchaseOrdersHint': 'Regroupement seulement. Les opérations, soldes, analyses et contrôles de doublon ne changent pas.',
    'confirm.receiptGroupHint': 'Regroupement seulement. Lier ou dissocier des reçus ne supprime aucune opération et ne modifie pas les soldes.',
    'confirm.purchaseOrderUnlink': 'Détacher',
    'confirm.purchaseOrderDelete': 'Supprimer la commande',
    'confirm.purchaseOrderWrite': 'Confirmer le regroupement',
    'confirm.cancel': 'Annuler',
    'confirm.cancelled': 'Annulé. Aucune modification effectuée.',
    'confirm.cancelledBadge': 'ANNULÉ',
    'confirm.errorBadge': 'ERREUR',
    'confirm.actionLabel': 'Action',
    'confirm.detailsLabel': 'Paramètres',
    'confirm.themeToggle': 'Basculer le thème clair/sombre',
  },
  es: {
    'confirm.title': 'Confirmación de escritura',
    'confirm.notWritten': 'ESCRITURA NO REALIZADA',
    'confirm.noRequest': 'No hay solicitud de confirmación.',
    'confirm.hint': 'Aún no es un hecho. Ningún tipo de cambio, operación o saldo cambia hasta que confirmes.',
    'confirm.button': 'Confirmar',
    'confirm.prompt': 'Confirma la escritura.',
    'confirm.sending': 'Enviando…',
    'confirm.notConfirmed': 'Escritura no confirmada',
    'confirm.written': 'ESCRITURA REALIZADA',
    'confirm.done': 'Listo. Es un hecho: los datos se han guardado.',
    'confirm.purchaseOrdersHint': 'Solo agrupación. No cambia operaciones, saldos, analítica ni la detección de duplicados.',
    'confirm.receiptGroupHint': 'Solo agrupación. Vincular o desvincular recibos nunca elimina operaciones ni modifica saldos.',
    'confirm.purchaseOrderUnlink': 'Desvincular',
    'confirm.purchaseOrderDelete': 'Eliminar pedido',
    'confirm.purchaseOrderWrite': 'Confirmar agrupación',
    'confirm.cancel': 'Cancelar',
    'confirm.cancelled': 'Cancelado. No se guardó ningún cambio.',
    'confirm.cancelledBadge': 'CANCELADO',
    'confirm.errorBadge': 'ERROR',
    'confirm.actionLabel': 'Acción',
    'confirm.detailsLabel': 'Parámetros',
    'confirm.themeToggle': 'Cambiar entre tema claro y oscuro',
  },
  pt: {
    'confirm.title': 'Confirmação de escrita',
    'confirm.notWritten': 'ESCRITA NÃO REALIZADA',
    'confirm.noRequest': 'Sem pedido de confirmação.',
    'confirm.hint': 'Ainda não é um facto. Nenhuma taxa, operação ou saldo muda até confirmar.',
    'confirm.button': 'Confirmar',
    'confirm.prompt': 'Confirme a escrita.',
    'confirm.sending': 'A enviar…',
    'confirm.notConfirmed': 'Escrita não confirmada',
    'confirm.written': 'ESCRITA REALIZADA',
    'confirm.done': 'Concluído. É um facto: os dados foram gravados.',
    'confirm.purchaseOrdersHint': 'Apenas agrupamento. Não altera operações, saldos, análise nem a deteção de duplicados.',
    'confirm.receiptGroupHint': 'Apenas agrupamento. Ligar ou desvincular recibos não elimina operações nem altera saldos.',
    'confirm.purchaseOrderUnlink': 'Desvincular',
    'confirm.purchaseOrderDelete': 'Apagar encomenda',
    'confirm.purchaseOrderWrite': 'Confirmar agrupamento',
    'confirm.cancel': 'Cancelar',
    'confirm.cancelled': 'Cancelado. Nenhuma alteração foi gravada.',
    'confirm.cancelledBadge': 'CANCELADO',
    'confirm.errorBadge': 'ERRO',
    'confirm.actionLabel': 'Ação',
    'confirm.detailsLabel': 'Parâmetros',
    'confirm.themeToggle': 'Alternar tema claro/escuro',
  },
  sr: {
    'confirm.title': 'Potvrda upisa',
    'confirm.notWritten': 'UPIS NIJE IZVRŠEN',
    'confirm.noRequest': 'Nema zahteva za potvrdu.',
    'confirm.hint': 'Ovo još nije činjenica. Kurs, transakcija ili stanje se ne menjaju dok ne potvrdite.',
    'confirm.button': 'Potvrdi',
    'confirm.prompt': 'Potvrdite upis.',
    'confirm.sending': 'Slanje…',
    'confirm.notConfirmed': 'Upis nije potvrđen',
    'confirm.written': 'UPIS IZVRŠEN',
    'confirm.done': 'Gotovo. Ovo je činjenica: podaci su upisani.',
    'confirm.purchaseOrdersHint': 'Samo grupisanje. Operacije, stanja, analitika i provera duplikata se ne menjaju.',
    'confirm.receiptGroupHint': 'Samo grupisanje. Povezivanje ili uklanjanje računa u grupi ne briše transakcije i ne menja stanja.',
    'confirm.purchaseOrderUnlink': 'Ukloni vezu',
    'confirm.purchaseOrderDelete': 'Obriši porudžbinu',
    'confirm.purchaseOrderWrite': 'Potvrdi grupisanje',
    'confirm.cancel': 'Otkaži',
    'confirm.cancelled': 'Otkazano. Ništa nije upisano.',
    'confirm.cancelledBadge': 'OTKAZANO',
    'confirm.errorBadge': 'GREŠKA',
    'confirm.actionLabel': 'Akcija',
    'confirm.detailsLabel': 'Parametri',
    'confirm.themeToggle': 'Promeni svetlu/tamnu temu',
  },
};

export function tWriteConfirm(locale, key) {
  const lang = mapLocaleTag(locale) ?? 'en';
  const catalog = WRITE_CONFIRM_LOCALES[lang] ?? WRITE_CONFIRM_LOCALES.en;
  return catalog[key] ?? WRITE_CONFIRM_LOCALES.en[key] ?? key;
}

export function resolveConfirmButtonLabel(locale, toolName) {
  const name = String(toolName || '');
  if (name === 'purchase_order_component_unlink') {
    return tWriteConfirm(locale, 'confirm.purchaseOrderUnlink');
  }
  if (name === 'purchase_order_delete') {
    return tWriteConfirm(locale, 'confirm.purchaseOrderDelete');
  }
  if (name.startsWith('purchase_order')) {
    return tWriteConfirm(locale, 'confirm.purchaseOrderWrite');
  }
  return tWriteConfirm(locale, 'confirm.button');
}

export function resolveWriteConfirmHint(locale, toolName) {
  const name = String(toolName || '');
  if (name.startsWith('purchase_order')) {
    return tWriteConfirm(locale, 'confirm.purchaseOrdersHint');
  }
  if (name.startsWith('receipt_group')) {
    return tWriteConfirm(locale, 'confirm.receiptGroupHint');
  }
  return tWriteConfirm(locale, 'confirm.hint');
}
