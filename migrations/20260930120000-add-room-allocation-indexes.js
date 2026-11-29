'use strict';

const INDEXES = [
  {
    table: 'roomdb',
    name: 'idx_roomdb_type_gender_status',
    fields: ['roomtype', 'gender', 'roomstatus']
  },
  {
    table: 'room_booking',
    name: 'idx_room_booking_checkin_checkout',
    fields: ['checkin', 'checkout']
  },
  {
    table: 'room_booking',
    name: 'idx_room_booking_roomno_checkout',
    fields: ['roomno', 'checkout']
  }
];

const hasIndex = async (queryInterface, table, name) => {
  const existing = await queryInterface.showIndex(table);
  return existing.some((i) => i.name === name);
};

/** @type {import('sequelize-cli').Migration} */
module.exports = {
  async up(queryInterface) {
    for (const { table, name, fields } of INDEXES) {
      if (!(await hasIndex(queryInterface, table, name))) {
        await queryInterface.addIndex(table, fields, { name });
      }
    }
  },

  async down(queryInterface) {
    for (const { table, name } of INDEXES) {
      if (await hasIndex(queryInterface, table, name)) {
        await queryInterface.removeIndex(table, name);
      }
    }
  }
};
