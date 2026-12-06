'use strict';

const TABLE = 'product_events';
const EVENT_ID_INDEX = 'product_events_event_id_unique';

module.exports = {
    async up(queryInterface, Sequelize) {
        await queryInterface.sequelize.transaction(async (transaction) => {
            await queryInterface.addColumn(
                TABLE,
                'event_id',
                {
                    type: Sequelize.UUID,
                    allowNull: true,
                },
                { transaction },
            );
            await queryInterface.addColumn(
                TABLE,
                'account_key',
                {
                    type: Sequelize.STRING(32),
                    allowNull: true,
                },
                { transaction },
            );
            await queryInterface.addIndex(TABLE, ['event_id'], {
                name: EVENT_ID_INDEX,
                unique: true,
                transaction,
            });
        });
    },

    async down(queryInterface) {
        await queryInterface.sequelize.transaction(async (transaction) => {
            await queryInterface.removeIndex(TABLE, EVENT_ID_INDEX, { transaction });
            await queryInterface.removeColumn(TABLE, 'account_key', { transaction });
            await queryInterface.removeColumn(TABLE, 'event_id', { transaction });
        });
    },
};
