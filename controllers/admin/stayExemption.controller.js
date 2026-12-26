import moment from 'moment';
import { CardDb, RoomBookingExemption } from '../../models/associations.js';
import { ERR_CARD_NOT_FOUND, MSG_UPDATE_SUCCESSFUL } from '../../config/constants.js';
import ApiError from '../../utils/ApiError.js';

// Members who may stay longer than the night limit, for good or for set dates.

const readForm = ({ is_permanent, valid_from, valid_to, reason }) => {
  const dates = [valid_from, valid_to];
  if (!is_permanent) {
    if (!dates.every((d) => moment(d, 'YYYY-MM-DD', true).isValid())) {
      throw new ApiError(400, 'Please enter both dates');
    }
    if (valid_from > valid_to) {
      throw new ApiError(400, 'The end date must be after the start date');
    }
  }
  return {
    is_permanent: Boolean(is_permanent),
    valid_from: is_permanent ? null : valid_from,
    valid_to: is_permanent ? null : valid_to,
    reason: reason?.trim().slice(0, 255) || null
  };
};

const findExemption = async (id) => {
  const exemption = await RoomBookingExemption.findByPk(id);
  if (!exemption) throw new ApiError(404, 'This member is no longer on the list');
  return exemption;
};

export const fetchExemptions = async (req, res) => {
  const data = await RoomBookingExemption.findAll({
    include: [{ model: CardDb, attributes: ['issuedto', 'mobno', 'center'] }],
    order: [['createdAt', 'DESC']]
  });
  return res.status(200).send({ message: 'Success', data });
};

export const createExemption = async (req, res) => {
  const form = readForm(req.body);
  const card = await CardDb.findOne({
    attributes: ['cardno'],
    where: { mobno: String(req.body.mobno || '') }
  });
  if (!card) throw new ApiError(404, ERR_CARD_NOT_FOUND);

  const { is_permanent, valid_from, valid_to } = form;
  const duplicate = await RoomBookingExemption.findOne({
    where: { cardno: card.cardno, is_permanent, valid_from, valid_to }
  });
  if (duplicate) throw new ApiError(400, 'This member is already on the list');

  const exemption = await RoomBookingExemption.create({
    ...form,
    cardno: card.cardno,
    updatedBy: req.user.username
  });
  req.log.info('stay_exemption_created', { id: exemption.id, cardno: card.cardno, ...form });
  return res.status(201).send({ message: 'Added', data: exemption });
};

export const updateExemption = async (req, res) => {
  const form = readForm(req.body);
  const exemption = await findExemption(req.params.id);
  await exemption.update({ ...form, updatedBy: req.user.username });
  req.log.info('stay_exemption_updated', { id: exemption.id, cardno: exemption.cardno, ...form });
  return res.status(200).send({ message: MSG_UPDATE_SUCCESSFUL, data: exemption });
};

export const deleteExemption = async (req, res) => {
  const exemption = await findExemption(req.params.id);
  await exemption.destroy();
  req.log.info('stay_exemption_removed', { id: exemption.id, cardno: exemption.cardno });
  return res.status(200).send({ message: 'Removed' });
};
