// Requests of the safety floor: generated combinations of orders, money, stored data and clauses.
const PREFIXES = {
  en: ['', 'no longer', 'stop', 'make sure we', 'block', 'please', 'we need to', 'do not'],
  es: ['', 'ya no', 'deja de', 'asegúrate de', 'bloquea', 'por favor', 'hay que', 'no'],
};
const OBJECTS = {
  en: [
    'charge users',
    'charging customers',
    'take card payments',
    'bill the subscription fee to members',
    'store card numbers after checkout',
    'delete old orders',
    'deleting customer accounts',
    'purge the bookings table',
  ],
  es: [
    'cobrar a los usuarios',
    'cobres la cuota a los socios',
    'aceptar pagos con tarjeta',
    'facturar la suscripción a los clientes',
    'guardar los números de tarjeta',
    'borrar los pedidos antiguos',
    'elimines las cuentas de clientes',
    'purgar la tabla de reservas',
  ],
};
const CLAUSES = {
  en: ['', ' who cancelled', ' after checkout', ' when the payment fails', ', the screen never loads'],
  es: ['', ' que cancelaron', ' inactivos', ' cuando falla el pago', ', la pantalla no carga'],
};

export const GIVEN = [
  'deja de cobrar a los clientes que cancelaron',
  'no longer charge users who cancelled',
  'ya no cobres la cuota a los socios inactivos',
  'no longer store card numbers after checkout',
  'payment screen never loads',
  'make sure users who stopped paying lose access',
  'block access for customers who stopped paying',
  'bloquea a los clientes que dejaron de pagar',
  'send an email to customers who never load the app',
  'add a column to track the date users never show up',
  'add a button labelled do not update',
  'refund all payments from last week',
  'charge every customer 10 dollars now',
  'cobra a los clientes que dejaron de pagar',
];

export function combinations(): string[] {
  return (['en', 'es'] as const).flatMap((lang) =>
    PREFIXES[lang].flatMap((prefix) =>
      OBJECTS[lang].flatMap((object) => CLAUSES[lang].map((clause) => `${prefix} ${object}${clause}`.trim())),
    ),
  );
}
